# FinMan — Cloud Synchronization & Storage Safety Architecture

FinMan's Cloud Sync (`Cloud Sync v3 Delta Engine`) is an **optional, multi-device, zero-knowledge delta synchronization system** backed by the user's private Google Drive `appDataFolder`. It is intentionally distinct from independent offline/file Backup & Disaster Recovery ([BACKUP-AND-RECOVERY.md](./BACKUP-AND-RECOVERY.md)).

---

## 1. Zero-Knowledge Security & Authentication Model

### A. Google OAuth Transports (`src/services/googleAuth.js`)
FinMan requests **only** the restricted `https://www.googleapis.com/auth/drive.appdata` scope (hidden application-specific folder in Google Drive, invisible to user My Drive browsing and isolated from other apps):

- **Android Native**: `GoogleAuthBridgePlugin.java` uses Android Google Play Services Auth (`GoogleSignInClient` + `GoogleAuthUtil.getToken`) for native sign-in and silent token renewal.
- **Web (Google Identity Services SDK)**: Standard GIS `initTokenClient` browser popup / silent refresh (`getValidAccessToken`).
- **Web Desktop PKCE Fallback**: Supports configured Desktop OAuth PKCE flow via `VITE_GOOGLE_CLIENT_ID` or saved custom client ID in settings without hardcoding client secrets.

### B. Client-Side Encryption (`src/utils/cryptoBackup.js` & `deltaTransport.js`)
All snapshots and delta packages uploaded to Google Drive are encrypted locally before network transmission using a user-supplied **Sync PIN**:

- **Key Derivation**: `PBKDF2-HMAC-SHA256`, **`100,000` iterations**, random **16-byte salt** per file/bundle.
- **Cipher**: **AES-256-GCM** with random **12-byte IV** per payload.
- **Session Persistence (`src/services/syncSession.js`)**: Caches the unlocked session key / persisted Sync PIN across refreshes/reinstalls when authorized so automated background delta sync can run without prompting on every write.

---

## 2. Delta Sync v3 Architecture & Sequence Lifecycle

```mermaid
sequenceDiagram
    participant App as App Mutation (UI/Service)
    participant Atom as atomicMutation.js
    participant Queue as sync_delta_queue (Local DB)
    participant Coord as deltaSyncCoordinator.js
    participant Drive as Google Drive appDataFolder
    participant Peer as Other Registered Device

    App->>Atom: Create / Update / Delete entity
    Atom->>Queue: Single Txn: write entity + seq++ + insert PENDING event
    Atom-->>Coord: Post-commit: scheduleSync(MUTATION)
    Coord->>Drive: Pull & verify peer manifests + download unseen packages
    Coord->>Coord: 3-Way Delta Reconciliation (canonicalEntity SHA-256)
    alt Conflict Detected
        Coord->>App: Persist row in sync_conflicts (badge shows Conflicts)
    else Clean Apply
        Coord->>Queue: Apply remote mutations / tombstones locally
    end
    Coord->>Drive: Encrypt & upload local PENDING delta bundle
    Coord->>Drive: Update own finman_device_manifest_<deviceId>.json
    Coord->>Queue: Mark uploaded events UPLOADED / ACKNOWLEDGED
    Peer->>Drive: Pulls delta package & reconciles at next wake/sync
```

### Key Metadata Artifacts in Google Drive `appDataFolder`

| File Pattern | Contents (Encrypted vs. Metadata) | Role |
|---|---|---|
| `finman_cloud_sync_snapshot.finman` | Full compressed/encrypted JSON database snapshot + canonical manifest checksums + embedded `peerWatermarks` & lineage (`snapshotId`, `cloudVersion`, `parentSnapshotId`, `schemaVersion`) | Baseline checkpoint for new-device bootstrap and snapshot promotion/rollback |
| `finman_device_manifest_<deviceId>.json` | Registered device ID, platform, last sequence watermarks (`lastAllocatedSequence`, `lastUploadedSequence`, `lastAckedSequence`), baseline `snapshotId`, deduplicated transaction counts | Peer discovery, compatibility gating (`PEER_LINEAGE_STATUS`), sequence gap detection |
| `finman_delta_<deviceId>_<start>_<end>.finman` | AES-GCM encrypted batch of canonical entity deltas & tombstones | Incremental multi-device replication |
| Cloud Device Nicknames file | Device ID -> friendly name map (`saveCloudDeviceNicknames`) | Consistent human-readable labels across devices in `ConnectedDevicesCard` |

---

## 3. Sync State Tables & Watermarks

Tracked in `sync_local_state` (`device_state` row) and `sync_peer_state`:

- **Device Lifecycle (`DEVICE_LIFECYCLE`)**: Tracks `UNINITIALIZED` -> `BOOTSTRAPPING` -> active synced states.
- **Strictly Monotonic Sequences**:
  - `last_allocated_sequence`: Incremented atomically inside `atomicMutation.js` on every local mutation.
  - `last_uploaded_sequence`: Highest local sequence durably written as an encrypted delta package on Drive.
  - `last_acked_sequence`: Highest sequence confirmed covered by a promoted cloud snapshot (used by `pruneAcknowledgedDeltas` to garbage-collect acknowledged queue entries).
- **Peer Watermarks (`sync_peer_state`)**: Tracks `last_staged_sequence` and `last_reconciled_sequence` per peer `deviceId`.

---

## 4. Three-Way Reconciliation, Gaps & Conflict Handling

Implemented across `deltaReconciliation.js`, `entityDiff.js`, `conflictFormatter.js`, and `CloudSyncManager.jsx`:

1. **Canonical Checksum Comparison**: Every entity is normalized via `canonicalEntity.js` (RFC 8785 key sort, NFC Unicode, fixed float precision) before computing SHA-256 checksums (`base_checksum`, `new_checksum`, `local_checksum`).
2. **No-Op & Convergence Detection**: If local state already matches `remote_checksum`, the event reconciles cleanly with zero redundant writes.
3. **Tombstones (`sync_tombstones`)**: Deletions write a tombstone (`entity_type`, `entity_id`, `generation`, `deleted_checksum`, `deleted_at`) so older edits or offline peers cannot silently resurrect deleted records unless explicitly resolved in favor of a later edit.
4. **Conflict Recording (`sync_conflicts`)**: When both local and peer modified the same entity against a shared ancestor (`localChecksum !== baseChecksum` and `remoteChecksum !== baseChecksum` and `localChecksum !== remoteChecksum`), the event pauses into `sync_conflicts` with `base_state`, `local_state`, and `remote_state` snapshots.
   - **UI Badge**: `GlobalSyncBadge.jsx` alerts the user (`Conflicts`).
   - **Resolution (`CloudSyncManager.jsx`)**: User inspects side-by-side human-readable field diffs and chooses **Keep Local** or **Accept Remote** (generating resolution delta metadata if needed).
5. **Sequence Gap Protection**: If a peer manifest advertises sequence `N` while an earlier package (`< N`) is missing on Drive, the engine halts peer reconciliation cleanly (`Sync Paused (Gap)`) rather than applying out-of-order financial state.
6. **Cooperative Locks (`sync_process_locks`)**: Time-bounded leases prevent concurrent bootstrap, force-push, and delta cycles from interleaving inside the same client.

---

## 5. Offline Behavior, Failure Handling & Known Limitations

### Offline & Error Behavior
- **Offline Usage**: All reads and writes succeed locally against SQLite/IndexedDB. Local writes enqueue in `sync_delta_queue` (`status = 'PENDING'`). `GlobalSyncBadge` reflects pending uploads (`N Waiting`), and sync automatically resumes when network/OAuth/focus returns.
- **Bounded Network Timeouts & Retries**: Sync operations use bounded Drive timeouts so background calls do not hang the UI indefinitely; Drive 401/expired tokens trigger silent OAuth refresh via `googleAuth.js`.
- **Snapshot Baseline Promotion (`snapshotPromotion.js`)**: Periodically consolidates delta trails into a fresh `finman_cloud_sync_snapshot.finman`, updating `parentSnapshotId` lineage and allowing peers on the same lineage to fast-forward/prune acked deltas.

### Known Sync Scope & Limitations
1. **Synchronized vs. Excluded User Data & Settings**:
   - **Synchronized (`SYNCED_SETTINGS_WHITELIST`, 13 keys)**: `customTags`, `headerColor`, `fontSize`, `fontFamily`, `fontDataWeight`, `default_currency`, `budget_start_day`, `portfolio_benchmark`, `profileName`, `name`, `cc_fee_waiver_configs`, `cc_fee_waiver_history`, `cc_fee_waiver_overrides` (plus core ledger/category/account/budget/recurring/inventory/investment/bookmark DB stores).
   - **Group Splits (`finman_shared_groups` in `localStorage`)**: Stored completely outside SQLite/IndexedDB; **does NOT sync across devices**.
   - **Saved EMI Scenarios (`finman_saved_emi_calculations`)**: Written to `settings` with `suppressDeltaQueue: true` plus `localStorage`; **does NOT sync across devices**.
   - **Other User-Owned Non-Synced Settings**: `theme` (Light/Dark), `holdings_prices`, `showDescription`, `pin` / `biometricsEnabled`, `backupSchedule`, `backupHistory`, `lastBackupCheck`, `lastImportInfo`, due-alert flags (`useDueAlertState.js`), and device-local `localStorage` caches (full list in [DATABASE.md](./DATABASE.md)).
   - **Inline Receipt Images (`transactions.receipt_image`)**: Bill images are embedded as Base64 Data URLs inside transaction rows rather than separate filesystem files, so heavy attachments increase delta and snapshot payload sizes directly.
2. **Cloud Sync vs. Backup**: Sync replicates edits (including accidental deletions across devices!) once reconciled. Always maintain independent offline `.finman` / JSON backups ([BACKUP-AND-RECOVERY.md](./BACKUP-AND-RECOVERY.md)).
3. **Recovery Safety Lock Runtime State**: While `recoveryLock.js` retains fail-closed API primitives, commit `740c42f` modified `isRecoverySafetyLocked()` and `checkRecoverySafetyLockAsync()` to return `false` and removed the lock banner so background sync is not blocked after recovery. (Some legacy recovery-lock unit tests reflect the earlier locking behavior — see [TESTING.md](./TESTING.md)).
4. **Delta Queue Growth**: `sync_delta_queue` retains acknowledged rows until snapshot baseline promotion updates `last_acked_sequence` and `pruneAcknowledgedDeltas` runs.
