# FinMan — Independent Backup & Disaster Recovery

**Backup & Disaster Recovery is distinct from Cloud Synchronization.**
- **Cloud Sync** replicates incremental changes and merges concurrent edits across active devices; an accidental bulk delete or unwanted edit synced across peers will propagate to all linked devices.
- **Independent Backups & Native Snapshots** capture point-in-time archival copies (`.finman` encrypted files, JSON/CSV exports, hot SQLite `.db` dumps, and pre-recovery rollback states) intended for recovery from human error, storage corruption, or device replacement.

> **Readiness Notice**: Manual export and restore functionality is **partially modernized and NOT yet end-to-end production-verified** for disaster recovery. Review Sections 2 and 3 carefully before relying on `Override` restores or CSV/Merge imports for critical data recovery.

---

## 1. Currently Implemented Functionality

Available under **Settings → Data Management (`DataManager`)** and **Reports → Custom Report**:

| Capability | Format / Mechanism | Status Notes | Source Modules |
|---|---|---|---|
| **Encrypted Full Backup Export/Decrypt** | `.finman` JSON wrapped in `PBKDF2-HMAC-SHA256` (`100,000` iter, 16-byte salt) + `AES-256-GCM` (12-byte IV) | Encrypts full payload exported from Data Management with user-entered Backup PIN (`>= 4` chars) | [`cryptoBackup.js`](../src/utils/cryptoBackup.js), [`Settings.jsx`](../src/components/Settings/Settings.jsx) |
| **Plaintext JSON Backup Export (`Backup Now` / `Export JSON`)** | Unencrypted JSON (`_finman_backup: true`) | Saves JSON file (`finman_backup_YYYY-MM-DD.json`), updates `lastBackupCheck` & last-3 `backupHistory` | [`Settings.jsx`](../src/components/Settings/Settings.jsx) |
| **RFC 4180 CSV Transactions Export** | UTF-8 BOM CSV | Exports ledger rows & extended columns (`Tags`, `recurring_rule_id`, `warranty_expiry`, `serial_no`, inline `receipt_image`, brokerage/trade fields) | [`Settings.jsx`](../src/components/Settings/Settings.jsx), [`csvParser.js`](../src/utils/csvParser.js) |
| **Custom Filtered Analytics Report** | `.xlsx` / `.csv` (SheetJS) | Period/FY/category-filtered statements written to browser download or Android `Directory.Documents` | [`ReportGenerator.jsx`](../src/components/Reports/ReportGenerator.jsx) |
| **Scheduled Backup Reminder** | `backupSchedule` + `lastBackupCheck` | Shows Dashboard banner (`useDueAlertState.js`) when scheduled interval elapses | [`useDueAlertState.js`](../src/hooks/useDueAlertState.js), [`App.jsx`](../src/App.jsx) |
| **Multi-Format Importers (`Merge` & `Override`)** | FinMan JSON/`.finman`, Money Manager XLS (`cell.w` Indian dates), CSV, CAMS/KFintech CAS PDF, Zerodha CSV/XLS | Pre-scan via `analyseImport`, duplicate skipping via `getRowStableKey`, cancellation & progress UI | [`AppContext.jsx`](../src/contexts/AppContext.jsx), [`transactions.js`](../src/database/transactions.js) |
| **Android Cloud Snapshot Streaming Recovery** | Java native streaming download + decrypt + SQLite staging DB | Avoids WebView heap OOM on multi-MB Drive `.finman` snapshots (`prepareStagingSnapshot`, `promoteStagingSnapshot`) | `NativeSnapshotRecoveryPlugin.java`, [`nativeSnapshotRecovery.js`](../src/services/nativeSnapshotRecovery.js) |
| **Cross-Environment Clipboard Sync** | `.finman` Base64/JSON clipboard text | Manual rescue/transfer of selected transactions across Web ↔ Android outside Drive | [`TransactionSyncModal.jsx`](../src/components/Transactions/TransactionSyncModal.jsx), [`finmanPayload.js`](../src/utils/finmanPayload.js) |

On Android, `saveFile` and `ReportGenerator.jsx` use `@capacitor/filesystem` (`Directory.Documents`) rather than Android Share sheets.

---

## 2. Implemented in Active BCP/DRP Workspace — Not Independently Restore-Verified

The active workspace contains Phase 2A BCP/DRP modules wired into [`Settings.jsx`](../src/components/Settings/Settings.jsx) and [`AppContext.jsx`](../src/contexts/AppContext.jsx):

1. **Unified Backup Payload Builder (`buildFullBackupPayload` in `src/services/backupEngine.js`)**:
   - Format `v3.0.0` (hardcoding `CURRENT_APP_VERSION = '2.3.0'` and schema `17`).
   - Queries **14 core entity tables** (`transactions`, `investment_transactions`, `accounts`, `sub_accounts`, `account_groups`, `account_mapping`, `categories`, `subcategories`, `budgets`, `recurring_rules`, `inventory`, `brokerages`, `investment_plans`, `transaction_bookmarks`) plus classified `USER_OWNED` and `MIGRATION_FLAGS` settings, computing `record_counts`, `financial_summary`, and a canonical SHA-256 `integrity_hash`.
2. **Staged Safe Restore Engine (`executeSafeRestore` in [`src/services/restoreEngine.js`](../src/services/restoreEngine.js))**:
   - Invoked by `AppContext.jsx` **only for full FinMan backup (`backupData`) imports in `Override` mode**.
   - Runs `validateBackupPayload` (header + `integrity_hash`), captures a pre-restore safety snapshot (`createPreRestoreSafetySnapshot`), normalizes entities preserving IDs, replaces the 14 entity tables + `settings`, clears sync delta/staging queues, sets `device_lifecycle_state = 'RESTORED_AWAITING_ALIGNMENT'`, and runs post-restore `computeFinancialSummary` reconciliation (`src/services/financialReconciliation.js`).
3. **Native SQLite Hot Snapshot Export (`exportNativeSQLite` -> `db.createNativeBackup`)**:
   - Executes `WAL` checkpoint + `VACUUM INTO` + `PRAGMA integrity_check` to `Directory.Documents/finman_sqlite_YYYY-MM-DD.db` on Android.

**Verification Status**: End-to-end restore flows across live Web IndexedDB, encrypted `.finman` roundtrips with real multi-year datasets, mid-restore failure rollback, and Android physical-device recovery have **not yet been independently restore-verified** by automated DRP acceptance suites or physical device tests.

---

## 3. Known Limitations, Missing Backup Stores & Vulnerabilities

Until the BCP/DRP work completes and verification passes, treat manual backup/restore with the following documented constraints:

1. **IndexedDB (`Web`) Lacks Cross-Store Atomic Rollback on `Override` Restore**:
   - On Android native SQLite, `executeSafeRestore` wraps table replacement inside `BEGIN IMMEDIATE ... COMMIT / ROLLBACK` with `PRAGMA foreign_keys = OFF` and post-commit `PRAGMA integrity_check`.
   - On Web IndexedDB, [`restoreEngine.js`](../src/services/restoreEngine.js) iterates `STORE` tables sequentially via `db.batchReplace(tbl, items)`. A crash, tab close, or late-store write failure leaves earlier stores overwritten; the pre-restore `allData` safety snapshot (`createPreRestoreSafetySnapshot`) is stored **only in volatile JS memory** while `localStorage` (`finman_pre_restore_safety_meta`) retains counts/metadata only.
2. **Destructive CSV / XLS `Override` Path Remains Unprotected**:
   - When `mode === 'override'` is chosen for non-full-backup files (CSV/Money Manager XLS), [`AppContext.jsx`](../src/contexts/AppContext.jsx) calls `createPreRestoreSafetySnapshot` (best-effort `.catch(() => {})`) and then immediately executes `deleteAllTransactions()` and `replaceAccounts`/`replaceCategories` before chunked `500`-row inserts—cancelling or failing mid-way leaves partial data without automated rollback.
3. **Missing Data & Stores Outside Current Backup/Restore**:
   - **`GroupSplitManager` ([`src/components/Groups/GroupSplitManager.jsx`](../src/components/Groups/GroupSplitManager.jsx))**: Stored exclusively in `localStorage` (`finman_shared_groups`); **not included** in `.finman`, JSON, SQLite `.db`, or Cloud Sync.
   - **Legacy `Merge` Mode Gaps ([`AppContext.jsx`](../src/contexts/AppContext.jsx))**: Importing a full FinMan backup in `Merge` mode does **not** invoke `executeSafeRestore`; it skips **`brokerages`**, **`investment_plans`**, **`transaction_bookmarks`**, and non-tag settings (e.g., `cc_fee_waiver_*`, `finman_saved_emi_calculations`), and its `inventory` block runs `DELETE FROM inventory` and inserts columns omitting `category` and `brand`.
   - **Sync State Tables (`8` stores) & `localStorage` State**: `sync_tombstones`, `sync_delta_queue`, `sync_local_state`, `sync_staged_packages`, `sync_staged_events`, `sync_peer_state`, `sync_process_locks`, `sync_conflicts`, plus `localStorage` keys (`finman_sidebar_collapsed`, due-alert flags, OAuth tokens, device caches) are intentionally excluded from portable backups.
4. **No UI Import Path for Exported `.db` Files**:
   - `DataManager`'s `<input type="file" accept=".csv,.xlsx,.xls,.xlsm,.json,.finman,.txt,.pdf">` cannot select or restore `.db` snapshots produced by `exportNativeSQLite`.
5. **Silent Query Failure Fallbacks During Export**:
   - `buildFullBackupPayload` appends `.catch(() => ({ values: [] }))` to every table query; an unexpected DB read failure would silently produce `0` rows for that store in the backup unless caught by external review of `record_counts`.
6. **Recovery Safety Lock Neutralized at Runtime**:
   - Commit `740c42f` altered [`recoveryLock.js`](../src/services/recoveryLock.js) so `isRecoverySafetyLocked()` returns `false` and `checkRecoverySafetyLockAsync()` clears legacy lock flags. While `executeSafeRestore` clears `sync_delta_queue` and sets `RESTORED_AWAITING_ALIGNMENT`, operators must still manually manage Cloud Sync state before testing restores on a linked account.

---

## 4. Planned BCP/DRP Improvements

- **Durable Web Pre-Restore Snapshot Persistence**: Persist pre-restore safety copies durably on Web before destructive mutations so browser crashes/refreshes cannot strand partial IndexedDB restores.
- **Full `Merge`-Mode Entity Parity**: Update backup `Merge` restore path to handle `brokerages`, `investment_plans`, `transaction_bookmarks`, full `inventory` columns (`category`, `brand`), and `USER_OWNED` settings safely.
- **Group Splits Persistence Migration**: Move `GroupSplitManager` data from `localStorage` into SQLite/IndexedDB so group trip expenses participate in both encrypted `.finman` backups and Cloud Sync.
- **Native `.db` Restore Workflow & Fail-Closed Export Errors**: Fail exports loudly if any store query throws instead of defaulting to `[]`, and add a validated UI restore path for `.db` snapshots on Android.
- **Automated + Physical-Device DRP Acceptance Verification**: Add end-to-end test suites verifying losslessness across all entity tables, inline receipt attachments, and financial reconciliation after simulated interrupted restores.
