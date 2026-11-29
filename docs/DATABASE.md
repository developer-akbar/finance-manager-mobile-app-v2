# FinMan — Database Schema, Migrations & Storage Model

FinMan persists its entire dataset locally using a **unified 23-store schema (`IDB_VERSION = 17` / SQLite WAL)** defined in [`src/database/db.js`](../src/database/db.js). Every application repository module queries and mutates both **Android SQLite (`@capacitor-community/sqlite`)** and **Web IndexedDB (`finman_v2`)** through the same interface.

---

## 1. Storage Engines & Parity

FinMan data spans **SQLite (Android)**, **IndexedDB (Web)**, **`localStorage`**, and **Filesystem exports**. Do **not** assume all application state resides in the 23 relational/object stores below.

| Persistence Tier | Engine / API | Configuration / Transactional Scope | Source Modules |
|---|---|---|---|
| **Android Structured DB** | SQLite via `@capacitor-community/sqlite` | Database `finman_v2` in `WAL` mode (`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;`). Supports multi-table `BEGIN IMMEDIATE ... COMMIT/ROLLBACK`. | [`src/database/db.js`](../src/database/db.js) |
| **Web Structured DB** | Browser IndexedDB | Database `finman_v2`, version `17`, 23 object stores created on `onupgradeneeded` via `STORE_DEFS`, queried via SQL subset parser (`parseWhere`, `parseAndRun`). Atomic multi-store writes happen in `atomicMutation.js`; `batchReplace` operates one store at a time. | [`src/database/db.js`](../src/database/db.js), [`atomicMutation.js`](../src/database/atomicMutation.js) |
| **WebView / Browser Key-Value** | `localStorage` | Unencrypted browser/WebView storage for Group Splits (`finman_shared_groups`), EMI mirror, OAuth/session caches, device nicknames/IDs, UI toggles, due alerts, and valuation cache (details in Section 4). | `GroupSplitManager.jsx`, `emiStorage.js`, `googleAuth.js`, `syncSession.js`, etc. |
| **Attachments & Native Disk Files** | Inline Base64 Data URLs + `@capacitor/filesystem` | Receipt/bill images are stored inline in `transactions.receipt_image` via `FileReader.readAsDataURL` (NOT external disk files). `@capacitor/filesystem` is used on Android for user exports (`.json`, `.finman`, `.csv`, `.xlsx`, `.db` under `Directory.Documents`) and snapshot staging cleanup. | [`AddTransaction.jsx`](../src/components/Transactions/AddTransaction.jsx), [`Settings.jsx`](../src/components/Settings/Settings.jsx), [`ReportGenerator.jsx`](../src/components/Reports/ReportGenerator.jsx) |
| **Test Harness (Node)** | `fake-indexeddb` | In-memory `globalThis.indexedDB` polyfill for `node --test`. | [`src/tests/`](../src/tests/) |

### Supported IDB SQL Subset (`parseWhere` / `parseAndRun`)
On Web, `db.js` interprets standard SQL statements issued by database modules against IndexedDB stores:
- Supports `SELECT`, `INSERT INTO`, `INSERT OR IGNORE`, `INSERT OR REPLACE`, `UPDATE`, `DELETE FROM`.
- Parses `WHERE` predicates including `1=1`, equality (`=`), `IS NULL`, `IS NOT NULL`, `IN (...)`, `AND` / `OR` boolean groups, `ORDER BY`, `LIMIT`, and `SELECT DISTINCT`.
- No-op compatibility pass-throughs for DDL statements (`PRAGMA`, `CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE`) since schema upgrades on Web run inside `onupgradeneeded`.

---

## 2. Entity-Relationship Overview

```mermaid
erDiagram
    ACCOUNT_GROUPS ||--o{ ACCOUNTS : "group_name -> name"
    ACCOUNTS ||--o{ SUB_ACCOUNTS : "account_id -> id"
    ACCOUNTS ||--o{ TRANSACTIONS : "account / from_account / to_account"
    CATEGORIES ||--o{ SUBCATEGORIES : "category_id -> id"
    CATEGORIES ||--o{ BUDGETS : "category -> name"
    RECURRING_RULES ||--o{ TRANSACTIONS : "recurring_rule_id -> id"
    BROKERAGES ||--o{ INVESTMENT_TRANSACTIONS : "brokerage / investment_account"
    INVESTMENT_PLANS }o--|| ACCOUNTS : "funding_account / investment_account"
    INVENTORY ||--o{ TRANSACTIONS : "#stock_ref_<id>"
    TRANSACTION_BOOKMARKS }o--o| TRANSACTIONS : "source_transaction_id"

    SYNC_LOCAL_STATE ||--o{ SYNC_DELTA_QUEUE : "device_id / sequence"
    SYNC_STAGED_PACKAGES ||--o{ SYNC_STAGED_EVENTS : "package_id"
    SYNC_PEER_STATE ||--o{ SYNC_STAGED_EVENTS : "peer_device_id"
```

---

## 3. Complete Store / Table Catalog (23 Stores in `STORE_DEFS`)

### A. Core Financial & Application Stores (15 Stores)

| # | Table / Store Name | Primary Key | Key Columns & Purpose |
|---|---|---|---|
| 1 | `transactions` | `id` (`TEXT`) | Core ledger (`date`, `time`, `account`, `from_account`, `to_account`, `category`, `subcategory`, `note`, `description`, `inr`, `amount`, `currency`, `type`, `created_at`, `updated_at`, `recurring_rule_id`, `tags`, `split_group_id`, `receipt_image`, `warranty_expiry`, `serial_no`, `sub_account`, `from_sub_account`, `to_sub_account`, device provenance fields `created_by_device_id`, `updated_by_device_id`, `created_by_provenance`, `updated_by_provenance`, plus investment charge columns `investment_account`, `actual_amount`, `total_charges`, `brokerage_charges`, `exchange_charges`, `stt_charges`, `sebi_charges`, `stamp_duty_charges`, `gst_charges`, `dp_charges`, `cdsl_charges`, `other_charges`, `security_display_name`, `settlement_mode`). |
| 2 | `accounts` | `id` (`TEXT`) | Accounts (`name`, `group_name`, `sort_order`, `created_at`, `acct_type`, `settlement_date`, `payment_due_days`, `is_asset`, `card_last4`). |
| 3 | `account_groups` | `id` (`TEXT`) | Ordered top-level account categories (`name`, `sort_order`). |
| 4 | `account_mapping` | `id` (`TEXT`) | Import normalization aliases (`source_name`, `account_name`). |
| 5 | `categories` | `id` (`TEXT`) | Top-level Income/Expense categories (`name`, `type`, `sort_order`). |
| 6 | `subcategories` | `id` (`TEXT`) | Child subcategories (`name`, `category_id`, `sort_order`). |
| 7 | `sub_accounts` | `id` (`TEXT`) | Platform/folio sub-accounts under parent accounts (`name`, `account_id`, `sort_order`). |
| 8 | `budgets` | `id` (`TEXT`) | Category spend targets (`category`, `amount`, `period`, `created_at`). |
| 9 | `settings` | `key` (`TEXT`) | Key/JSON-value store (`key`, `value`) for app settings, Sync metadata, Fee Waiver rules, saved EMI scenarios, and durable recovery blobs. |
| 10 | `recurring_rules` | `id` (`TEXT`) | Repeat & instalment schedules (`rule_type`, `status`, `txn_type`, `account`, `from_account`, `to_account`, `category`, `subcategory`, `base_note`, `description`, `currency`, `total_amount`, `amount_per_part`, `total_days`, `total_parts`, `completed_parts`, `start_date`, `next_date`, `end_date`, `schedule_mode`, `frequency`, `created_at`, `updated_at`). |
| 11 | `inventory` | `id` (`TEXT`) | Physical stock/pantry batches (`name`, `qty`, `unit`, `price`, `discounted_price`, `status`, `purchased_date`, `notes`, `updated_at`, `sub_qty`, `sub_unit`, `original_qty`, `pack_qty`, `discount_type`, `discount_value`, `category`, `brand`). |
| 12 | `investment_transactions` | `id` (`TEXT`) | Dedicated equity & mutual fund ledger sharing transaction base fields + `investment_transaction_type` (`BUY`/`SELL`/etc.), `brokerage`, `security_symbol`, `security_isin`, `quantity`, `unit_price`, `trade_value`, `cost_basis`, `cash_impact`, `position_qty_change`, `realized_pnl`, `trade_id`, `order_id`, `exchange`, `segment`, `source`, `investment_account`, `actual_amount`, itemized charges (`total_charges`, `brokerage_charges`, `exchange_charges`, `stt_charges`, `sebi_charges`, `stamp_duty_charges`, `gst_charges`, `dp_charges`, `cdsl_charges`, `other_charges`), `security_display_name`, `settlement_mode`, and device audit provenance. |
| 13 | `brokerages` | `id` (`TEXT`) | Brokerage platforms (`name TEXT UNIQUE`, `bank_account`, `owner`). |
| 14 | `investment_plans` | `id` (`TEXT`) | Planned SIP/investment templates (`name`, `frequency`, `planned_amount`, `investment_type`, `owner`, `investment_account`, `funding_account`, `brokerage`, `sub_account`, `security_symbol`, `security_isin`, `security_name`, `folio`, `holding_mode`, `note`, `description`, `tags`, `next_due_date`, `active`, `target_amount`, `current_value`, `created_at`, `updated_at`). |
| 15 | `transaction_bookmarks` | `id` (`TEXT`) | Quick-entry saved templates (`name`, `transaction_type`, `template_data`, `source_transaction_id`, `sort_order`, `usage_count`, `last_used_at`, `created_at`, `updated_at`). |

### B. Cloud Sync v3 & Conflict Stores (8 Stores)

| # | Table / Store Name | Primary Key | Purpose |
|---|---|---|---|
| 16 | `sync_tombstones` | `id` (`TEXT`) | Deleted entity records (`entity_type`, `entity_id`, `generation`, `deleted_checksum`, `deleted_at`) preventing resurrection by stale peers. |
| 17 | `sync_delta_queue` | `event_id` (`TEXT`) | Outbound local mutation log (`device_id`, `sequence`, `timestamp`, `collection`, `entity_id`, `operation`, `base_checksum`, `new_checksum`, `tombstone_generation`, `payload`, `status`, `bundle_id`, `bundle_index`, `bundle_total`, `bundle_checksum`, `parent_event_id`, `resolution_type`, `resolved_event_id`, `resolved_conflict_id`, `acknowledged_at`, `created_at`). Indexed on `sequence` and `status`. |
| 18 | `sync_local_state` | `key` (`TEXT`) | Local sync checkpoint (`device_state`: `device_id`, `base_snapshot_id`, `base_cloud_version`, `last_parent_snapshot_id`, `lifecycle_state`, `last_allocated_sequence`, `last_uploaded_sequence`, `last_pushed_sequence`, `last_acked_sequence`, `updated_at`). |
| 19 | `sync_staged_packages` | `package_id` (`TEXT`) | Downloaded remote encrypted bundles awaiting sequential staging (`device_id`, `sequence_range`, `base_snapshot_id`, `start_sequence`, `end_sequence`, `event_count`, `package_checksum`, `drive_file_id`, `staged_at`, `status`). |
| 20 | `sync_staged_events` | `event_id` (`TEXT`) | Unpacked peer delta events staged before 3-way reconciliation (`package_id`, `device_id`, `sequence`, `timestamp`, `collection`, `entity_id`, `operation`, checksums, bundle metadata, `staged_at`, `status`). |
| 21 | `sync_peer_state` | `peer_device_id` (`TEXT`) | Per-peer watermarks (`last_staged_sequence`, `last_reconciled_sequence`, `base_snapshot_id`, `updated_at`). |
| 22 | `sync_process_locks` | `lock_name` (`TEXT`) | Cooperative lease locks (`owner_token`, `expires_at`, `updated_at`) preventing concurrent bootstrap/delta sync races. |
| 23 | `sync_conflicts` | `conflict_id` (`TEXT`) | Unresolved/resolved 3-way conflicts (`collection`, `entity_type`, `entity_id`, `conflict_type`, `peer_device_id`, `event_id`, `package_id`, `base_checksum`, `local_checksum`, `remote_checksum`, `base_state`, `local_state`, `remote_state`, `local_payload`, `remote_payload`, `status`, `resolution`, `created_at`, `detected_at`, `resolved_at`). |

### Indexes
- `idx_sync_delta_queue_sequence` on `sync_delta_queue (sequence)`
- `idx_sync_delta_queue_status` on `sync_delta_queue (status)`

---

## 4. Data Ownership, Cloud Sync Whitelist & `localStorage` Inventory

Persisted configuration and feature state is partitioned strictly across SQLite/IDB `settings` and `localStorage` ([`db.js`](../src/database/db.js), [`settings.js`](../src/database/settings.js), and BCP/DRP `SETTINGS_CLASSIFICATION`):

### A. Google Drive Synchronized Settings (`SYNCED_SETTINGS_WHITELIST`, 13 keys)
Mutations to these keys in `settings` emit delta events and replicate via Cloud Sync v3:
- `customTags`, `headerColor`, `fontSize`, `fontFamily`, `fontDataWeight`, `default_currency`, `budget_start_day`, `portfolio_benchmark`, `profileName`, `name`, `cc_fee_waiver_configs`, `cc_fee_waiver_history`, `cc_fee_waiver_overrides`.

### B. User-Owned Settings & Feature Stores **Excluded from Cloud Sync**
Stored locally and intentionally **not** synced to Google Drive peers:
- **In DB `settings` table**:
  - `theme` (`'dark'` / `'light'`, explicitly kept device-local per `6195ad1`)
  - `finman_saved_emi_calculations` (written with `suppressDeltaQueue: true` in [`emiStorage.js`](../src/utils/emiStorage.js) + mirrored in `localStorage`)
  - `holdings_prices`, `showDescription`, `pin`, `pinIdleSeconds`, `biometricsEnabled`, `backupSchedule`, `backupHistory`, `lastBackupCheck`, `lastImportInfo`
  - Migration flags: `sub_accounts_migrated_v2`, `historical_charges_reconciled`
- **Large Local Recovery Blobs (`LARGE_BLOB_SETTINGS_KEYS`)**: `pre_recovery_durable_backup`, `pre_recovery_quarantined_deltas`, `sync_base_manifest` (stripped from general `getSettings()` reads to avoid saturating JS heap).

### C. Complete `localStorage` Persistence Inventory (Outside SQLite / IndexedDB)

| `localStorage` Key | Owning Module | Purpose & Sync/Backup Behavior |
|---|---|---|
| `finman_shared_groups` | [`GroupSplitManager.jsx`](../src/components/Groups/GroupSplitManager.jsx) | **Group Splits & Trips** ledger (seeds `DEFAULT_SAMPLE_GROUPS`). **Does NOT sync to Google Drive and is NOT included in DB `.finman`/JSON backups.** |
| `finman_saved_emi_calculations` | [`emiStorage.js`](../src/utils/emiStorage.js) | Offline mirror/fallback for Saved EMI scenarios (primary copy in `settings`). **Excluded from Cloud Sync.** |
| `finman_sidebar_collapsed` | [`Layout.jsx`](../src/components/Layout/Layout.jsx) | Desktop collapsible sidebar state (device-local). |
| `finman-paid-due-alerts`, `finman-dismissed-due-alerts` | [`useDueAlertState.js`](../src/hooks/useDueAlertState.js) | Local tracking of dismissed/paid credit card due alerts. |
| `finman_local_device_id`, `finman_device_registry_cache`, `finman_device_nicknames` | [`deviceAudit.js`](../src/services/deviceAudit.js), `deviceManifest.js`, `ConnectedDevicesCard.jsx` | Device UUID identity cache & nickname map (nicknames also sync separately to a Drive cloud file). |
| `finman_gdrive_token`, `finman_gdrive_token_expiry`, `finman_gdrive_linked`, `finman_gdrive_email`, `finman_gdrive_display_name` | [`googleAuth.js`](../src/services/googleAuth.js) | Google OAuth access token cache, expiry, link flag, and linked account metadata. |
| `finman_persisted_sync_pin` | [`syncSession.js`](../src/services/syncSession.js) | Device-local persisted Sync PIN / session unlock token. |
| `finman_recovery_safety_lock`, `finman_pre_restore_safety_meta` | [`recoveryLock.js`](../src/services/recoveryLock.js), [`restoreEngine.js`](../src/services/restoreEngine.js) | Legacy recovery lock metadata and pre-restore count metadata (`data` payload is NOT in `localStorage`). |
| `finman_valuation_cache_v1` | [`valuationProvider.js`](../src/utils/valuationProvider.js) | Cached market LTP/NAV quote lookup results. |

---

## 5. Atomic Mutation & Monotonic Sequence Guarantees

Implemented in [`src/database/atomicMutation.js`](../src/database/atomicMutation.js):

1. Every domain write (`executeAtomicMutation` or `executeAtomicBatch`) runs inside **one single transaction** (SQLite transaction on Android; `readwrite` IndexedDB transaction across entity store + `sync_local_state` + `sync_delta_queue` + `sync_tombstones` on Web).
2. If preconditions (`expectedEntityChecksum` / existence check) fail, it throws `PRECONDITION_FAILED` instead of silently overwriting concurrent state.
3. Busy/lock errors (`SQLITE_BUSY`) trigger up to **3 retries**.
4. Sequence numbers (`last_allocated_sequence`) advance strictly monotonically and are committed atomically alongside the domain mutation.
5. `scheduleSync(SYNC_TRIGGER.MUTATION)` is fired only after durable commit succeeds.

---

## 6. Default Seed Data (`src/database/defaults.js`)

When initializing a fresh empty database (and `shouldSuppressLocalSeeding()` is false):

- **5 Account Groups**: `Bank Accounts`, `Cash`, `Credit Cards`, `Investments`, `Loans`
- **12 Default Accounts**:
  - `Bank Accounts`: `HDFC Savings`, `SBI Savings`, `ICICI Current`
  - `Cash`: `Cash Wallet`
  - `Credit Cards`: `HDFC Credit Card`, `SBI Credit Card`
  - `Investments`: `Share Market` (`Zerodha`, `Fareeda Groww`), `Liquid Mutual Funds` (`Fareeda Groww`, `Ammi Groww`, `Ak ETMoney`), `Mutual Funds Tax Saver` (`Ak ETMoney`), `PPF`
  - `Loans`: `Home Loan`, `Car Loan`
- **16 Default Categories**:
  - **12 Expense Categories**: `Food & Dining`, `Transport`, `Shopping`, `Bills & Utilities`, `Health`, `Education`, `Entertainment`, `Home`, `Family`, `Finance`, `Investments`, `Miscellaneous` (each with default subcategories)
  - **4 Income Categories**: `Salary`, `Business`, `Investment Returns`, `Other Income` (each with default subcategories)

---

## 7. Schema Migrations & Lifecycle Maintenance

FinMan uses idempotent startup/schema helpers so upgrades never fail if columns or stores already exist:

- **SQLite Safe Column Migration (`safeAddCol` in `db.js`)**: Checks column presence before emitting `ALTER TABLE ... ADD COLUMN` to eliminate duplicate-column crashes on Android upgrades.
- **IndexedDB Version Upgrades**: Upgrading to `IDB_VERSION = 17` inspects `db.objectStoreNames` and creates any missing stores from `STORE_DEFS` without wiping existing stores.
- **`ensureSyncSchema(db)`**: Ensures all sync columns, `investment_plans` target/value columns, `recurring_rules.updated_at`, delta queue indexes, and executes `pruneAcknowledgedDeltas(db)` (deleting `ACKNOWLEDGED` delta events with `sequence <= last_acked_sequence`).
- **Domain Reconciliations on Boot (`AppContext.jsx`)**:
  - `sub_accounts_migrated_v2`: Migrates brokerage/folio sub-accounts cleanly into `sub_accounts`.
  - `historical_charges_reconciled`: Separates historical investment fee charges into non-expense `inv_charge_` ledger semantics.
  - `migrateExistingBrokerages`: Canonicalizes default brokerages (`UNIQUE(name)`).
  - Legacy device provenance attribution utility (`legacyDeviceAuditMigration.js`) tags legacy rows safely (`LEGACY_ASSIGNED`) without altering financial values or timestamps.
