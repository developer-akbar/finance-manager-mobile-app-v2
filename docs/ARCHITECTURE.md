# FinMan — Technical Architecture

FinMan is built as an **offline-first hybrid single-page application** written in React 18 and bundled with Vite 5. The exact same UI and domain logic execute inside a desktop/mobile web browser (backed by IndexedDB) and inside an Android WebView wrapped by Capacitor (backed by native SQLite in `WAL` mode and custom Java Capacitor plugins).

---

## 1. High-Level System Architecture

```mermaid
flowchart TB
    subgraph UI["Presentation Layer (React 18 + CSS Variables)"]
        App["App.jsx (9 Views + Android Back Handler)"]
        Layout["Layout.jsx (Sidebar / Mobile Bottom Nav + GlobalSyncBadge)"]
        Modals["AddTransaction / SearchView / Drawers / Modals"]
    end

    subgraph State["State & Hooks Layer"]
        Ctx["AppContext.jsx (Central Reducer & Domain Actions)"]
        Hooks["useDashboardAnalytics / usePortfolio / useDueAlertState / useSwipe"]
    end

    subgraph Domain["Domain Engines & Utilities (src/utils/*)"]
        FinRules["EMI / CC Billing / Fee Waiver / Stock FIFO / Debt"]
        InvEng["BrokerageAccounting / MFPositionEngine / PortfolioAgg / XIRR"]
        Parsers["CAS PDF / Brokerage CSV / MoneyMgr XLS / SMS / FinMan Payload"]
        Crypto["PBKDF2 + AES-256-GCM / RFC 8785 Canonicalizer"]
    end

    subgraph Storage["Unified Database Abstraction (src/database/*)"]
        Atomic["atomicMutation.js (Single-Txn Write + Monotonic Seq + Preconditions)"]
        DB["db.js (SQLite <-> IndexedDB Parity Engine, 23 Stores, v17)"]
        SQLite["Android: @capacitor-community/sqlite (WAL)"]
        IDB["Web: Browser IndexedDB (finman_v2) + parseWhere"]
    end

    subgraph SyncAndNative["Sync, Valuations & Native Bridges"]
        Delta["deltaSyncCoordinator / deltaTransport / deltaReconciliation"]
        Cloud["cloudSyncEngine / deviceManifest / snapshotDeviceImport"]
        GDrive["Google Drive appDataFolder (googleDriveSync.js / googleAuth.js)"]
        NativeJava["Android Java Plugins: GoogleAuthBridge, NativeSnapshotRecovery, StatusBarTheme"]
        Market["Valuations: api.mfapi.in + Yahoo Finance (/api/yahoo or CapacitorHttp)"]
    end

    UI --> State
    State --> Domain
    State --> Storage
    Storage --> Atomic
    Atomic --> DB
    DB -->|Android| SQLite
    DB -->|Web| IDB
    Atomic -->|scheduleSync on commit| Delta
    Delta --> Cloud
    Cloud --> GDrive
    GDrive -->|Android OAuth & Safe Decrypt| NativeJava
    Hooks --> Market
```

---

## 2. Repository Layout

```text
finman-v2/
├── android/                                 # Capacitor Android native project (Gradle, Java 17, SDK 24..36)
│   ├── variables.gradle                     # minSdkVersion=24, compile/targetSdkVersion=36
│   └── app/src/main/java/com/akbar/finman/
│       ├── MainActivity.java                # Registers custom plugins & StatusBarThemePlugin
│       ├── GoogleAuthBridgePlugin.java      # Native Google Sign-In + Drive appData token + keepScreenOn
│       └── NativeSnapshotRecoveryPlugin.java# Memory-safe streaming download/decrypt/SQLite staging
├── change-logs/                             # Versioned release notes (v2.2.1.0 .. v2.2.1.4 + UNRELEASED)
├── docs/                                    # Architecture, DB, business rules, sync, recovery & dev docs
├── public/                                  # Static assets & app icons (48..1024px)
├── src/
│   ├── components/                          # 78 UI components organized by domain
│   │   ├── Accounts/                        # Accounts, AccountDetail, CardOptimizer, FeeWaiver, DebtTracker, Warranty, StockManager, InvestmentsPortfolio
│   │   ├── Analytics/                       # Analytics
│   │   ├── Bookmarks/                       # Saved transaction templates
│   │   ├── Categories/                      # Category & subcategory drill-downs
│   │   ├── Common/                          # BackButton, CalendarDatePicker, GlobalSyncBadge, PinLock, Autocomplete
│   │   ├── Dashboard/                       # Dashboard, EmiCalculator, useDashboardAnalytics & insight cards
│   │   ├── Groups/                          # GroupSplitManager
│   │   ├── Investments/                     # InvestmentPlansModal & InvestmentPlanPickerModal
│   │   ├── Layout/                          # Responsive sidebar / bottom nav shell
│   │   ├── Reports/                         # ReportGenerator (custom Excel/CSV exports)
│   │   ├── Settings/                        # Settings hubs, CloudSyncManager, ConnectedDevicesCard
│   │   └── Transactions/                    # Transactions ledger, AddTransaction, TransactionSyncModal
│   ├── contexts/AppContext.jsx              # Global reducer, initialization, seed/migrations & action dispatchers
│   ├── database/                            # 19 DB modules (db.js, atomicMutation.js, transactions.js, etc.)
│   ├── hooks/                               # useDashboardAnalytics.js, useDueAlertState.js, usePortfolio.js
│   ├── services/                            # Auth, Sync v3, Manifests, Snapshot Recovery, Historical Prices & BCP engines
│   ├── styles/index.css                     # CSS custom properties, dark/light themes, layout tokens
│   ├── tests/                               # 109 Node test runner suites (*.test.js)
│   ├── utils/                               # 40 domain engines, parsers, formatters & crypto utilities
│   ├── App.jsx                              # View router, fail-closed DB gate, Android back stack, PIN gate
│   └── main.jsx                             # React 18 StrictMode entry, numeric auto-select, recovery checks
├── capacitor.config.json                    # App ID com.akbar.finman, webDir dist
├── package.json                             # Dependencies & npm scripts
├── vercel.json                              # Production proxy rewrites (/api/yahoo, /api/yahoo2) & SPA fallback
└── vite.config.js                           # Vite bundler config, dev port 5173, Yahoo dev proxy
```

---

## 3. Frontend Architecture & Routing

### Entry Point (`src/main.jsx`)
- Mounts React 18 inside `StrictMode`.
- Attaches touch/mouse numeric input selection conveniences so tapping amount fields selects existing digits cleanly.
- Exposes explicit native diagnostic hooks (`__finmanVerifyNativeBackup`, `__finmanExecuteSelfRestore`) and verifies recovery lock state at boot.

### Application Router & Safety Shell (`src/App.jsx`)
- **No URL Router Dependency**: Navigation state lives in `AppContext` (`state.view`, `state.viewParams`) rather than browser URL routes, ensuring identical behavior under `file://` / Capacitor `https://localhost` WebView and Vercel web hosting (`base: './'` in `vite.config.js`).
- **9 Views**: `dashboard`, `transactions`, `portfolio`, `bookmarks`, `accounts`, `categories`, `analytics`, `settings`, `cloud_sync`.
- **Fail-Closed Database Error Screen**: If `getDB()` / SQLite or IndexedDB initialization fails (`state.dbError`), the UI refuses to fall back to in-memory dummy state and displays a recovery/error screen.
- **PIN & Biometric Gate (`PinLock.jsx`)**: Wraps the authenticated workspace. Locks **only when returning from background** (`visibilityState === 'hidden'` or Capacitor `appStateChange` inactive for `>= 5000 ms`), enforcing a 5-attempt / 30-second cooldown and native biometric prompt when enabled.
- **Hardware Back Button Handler**: On Capacitor Android, `@capacitor/app`'s `backButton` listener pops UI in strict priority order:
  1. Open modal (`showAdd`, global search, drawers)
  2. Component-registered `backInterceptRef` (sub-screens inside Settings, Accounts drill-down, Multi-select)
  3. View drill-down parameters (`viewParams`)
  4. Non-dashboard view -> return to `dashboard`
  5. Double-press exit toast.

### State Management (`src/contexts/AppContext.jsx`)
- Uses a single `useReducer` (`initialState` + `reducer`) hydrated asynchronously via `load()`.
- Dispatches batched state loads cleanly: `transactions` (merged from regular + investment ledgers), `accounts`, `accountGroups`, `accountMapping`, `subAccounts`, `categories`, `subcategories`, `budgets`, `settings`, `recurringRules`, `investmentPlans`, `bookmarks`, `brokerages`, `inventory`.
- Synchronizes `headerColor` to CSS variables (`--accent`, etc.) and invokes Android native `StatusBarTheme.setTheme` so the OS status bar color adapts dynamically.
- Seeds default data (`src/database/defaults.js`) on empty DB **only when not suppressed by cloud bootstrap** (`shouldSuppressLocalSeeding()`).
- Runs idempotent boot-time tasks: legacy brokerage subaccount migration (`sub_accounts_migrated_v2`), charge separation (`historical_charges_reconciled`), due repeat rule processing (`processDueRepeat`), and background Delta Sync initialization (`initDeltaSyncRuntime`).

---

## 4. Dual-Platform Storage Abstraction (`src/database/`)

FinMan maintains an architectural invariant: **all application and domain modules speak one unified `db` interface**, regardless of whether they run on Android SQLite or Browser IndexedDB.

```mermaid
flowchart LR
    Caller["Database Modules (transactions, accounts, inventory...)"] --> Atomic["executeAtomicMutation / executeAtomicBatch"]
    Atomic -->|Android: Capacitor.isNativePlatform| SQLite["CapacitorSQLite (finman_v2.db, WAL mode)"]
    Atomic -->|Web Browser| IDB["IDB Wrapper (IndexedDB finman_v2 v17)"]
    SQLite --> DeltaOut["Inserts sync_delta_queue row in SAME transaction"]
    IDB --> DeltaOutIDB["Writes store + sync_delta_queue in SAME IDBTransaction"]
```

- **Unified SQL-Subset Shim (`src/database/db.js`)**:
  - On Android, `execute`, `run`, `query`, `executeSet` call `@capacitor-community/sqlite` directly with `PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;`.
  - On Web, `db.js` wraps IndexedDB (`IDB_VERSION = 17`, 23 `STORE_DEFS`) behind an identical async `execute` / `run` / `query` / `batchReplace` / `bulkInsertIgnore` API, including a custom SQL `SELECT`/`INSERT`/`UPDATE`/`DELETE` parser (`parseWhere`, `parseAndRun`) supporting `1=1`, `IS NULL`, `IS NOT NULL`, `IN (...)`, `AND`/`OR`, `ORDER BY`, and `LIMIT`.
- **Single-Transaction Atomic Mutations (`src/database/atomicMutation.js`)**:
  - Every sync-tracked create/update/delete runs inside `executeAtomicMutation` or `executeAtomicBatch`.
  - Reads preconditions (if supplied -> throws `PRECONDITION_FAILED` on drift, retrying up to 3 times on `SQLITE_BUSY` / lock contention).
  - Applies the entity change **plus** allocates a strictly monotonic `sequence` number in `sync_local_state` **plus** appends an event to `sync_delta_queue` inside a single SQLite/IDB transaction.
  - Only after commit does it invoke `scheduleSync(SYNC_TRIGGER.MUTATION)`.

---

## 5. Non-Database Persistence & Attachment Architecture

Not all persistent FinMan data lives in the 23 SQLite / IndexedDB stores; data spans four distinct persistence mechanisms:

1. **Android SQLite (`WAL` mode) & Web IndexedDB (`IDB_VERSION = 17`)**: Primary ledger, accounts, investments, recurring rules, inventory, sync logs, and `settings` table ([DATABASE.md](./DATABASE.md)).
2. **Browser / WebView `localStorage`**: Used directly (bypassing `db.js`) for **Group Splits & Trips** (`finman_shared_groups` in [`GroupSplitManager.jsx`](../src/components/Groups/GroupSplitManager.jsx)), mirror fallback of **Saved EMI Calculations** (`finman_saved_emi_calculations` in [`emiStorage.js`](../src/utils/emiStorage.js)), OAuth tokens/account state (`googleAuth.js`), Sync PIN session persistence (`syncSession.js`), device identity/nickname caches (`deviceAudit.js`), due-alert flags (`useDueAlertState.js`), UI sidebar state (`Layout.jsx`), and live market quote cache (`valuationProvider.js`). Data stored solely in `localStorage` does **not** sync via Google Drive.
3. **Inline Receipt Attachments (`transactions.receipt_image`)**: Attached bill photos in [`AddTransaction.jsx`](../src/components/Transactions/AddTransaction.jsx) are read via `FileReader.readAsDataURL` and stored **inline as Base64 Data URLs** inside `transactions.receipt_image` rather than as separate disk files. They travel inside DB rows, backups, and sync payloads.
4. **Native Filesystem Exports (`@capacitor/filesystem`)**: On Android, exported backups (`.json`, `.finman`, `.csv`, `.db` in [`Settings.jsx`](../src/components/Settings/Settings.jsx)) and analytics reports (`.xlsx`/`.csv` in [`ReportGenerator.jsx`](../src/components/Reports/ReportGenerator.jsx)) are written to Android `Directory.Documents`; `db.js` also uses `Filesystem.deleteFile` / `Filesystem.rename` during native snapshot management.

---

## 6. Android Native Bridges (`android/`)

Defined in `android/app/src/main/java/com/akbar/finman/` and `MainActivity.java`:

| Plugin Class | Registered Name | Purpose |
|---|---|---|
| `CapacitorSQLitePlugin` | `CapacitorSQLite` | Local SQLite DB storage & native `VACUUM INTO` hot backups |
| `GoogleAuthBridgePlugin` | `GoogleAuthBridge` | Native Google Sign-In (`GoogleSignInOptions` with `drive.appdata` scope), `GoogleAuthUtil.getToken` silent refresh, explicit sign-out/disconnect, and `setKeepScreenOn` wakelock for large syncs |
| `NativeSnapshotRecoveryPlugin` | `NativeSnapshotRecovery` | Streams huge Drive snapshot `.finman` files directly to disk in Java, runs PBKDF2-HMAC-SHA256 + AES-256-GCM decryption without holding multi-MB JSON strings in JS WebView heap, validates JSON, and stages a clean SQLite `.db` for atomic promotion (`prepareStagingSnapshot`, `cleanupStagingSnapshot`, `testVerifyCrypto`) |
| `StatusBarThemePlugin` (inline in `MainActivity.java`) | `StatusBarTheme` | Updates Android status bar background color and light/dark icon appearance (`WindowInsetsControllerCompat`) |

---

## 7. External Integrations & Network Architecture

FinMan does **not** operate any FinMan backend server. The app communicates directly with only three external public/user-authorized services:

| Service | Transport (Web vs. Android) | Usage & Caching |
|---|---|---|
| **Google Drive API (`appDataFolder`)** & **Google Identity (`GIS` / Play Services)** | Web: GIS Token Client + PKCE Desktop fallback (`fetch`)<br>Android: `GoogleAuthBridgePlugin` + `fetch` | Optional encrypted Cloud Sync v3 (snapshots, manifests, delta packages, device nicknames). User-authorized `drive.appdata` scope only. |
| **AMFI Mutual Fund API (`api.mfapi.in`)** | Direct HTTPS `fetch` / `CapacitorHttp` | Latest & historical Mutual Fund NAV series mapped from AMFI scheme codes (`ISIN_TO_SCHEME_MAP` + fallback lookup). Cached 4 hours in memory + `sessionStorage`. |
| **Yahoo Finance (`v8/finance/chart`)** | Web: `/api/yahoo` & `/api/yahoo2` proxy (Vite dev & Vercel `vercel.json` rewrites) + direct fallback<br>Android: `CapacitorHttp.get` | Live LTP & historical OHLC prices for Indian NSE (`.NS`) / BSE (`.BO`) equities and ETFs. Cached per session. |

---

## Related Documents

- [DATABASE.md](./DATABASE.md) — Complete 23-table schema, indexes, migrations, and SQL/IDB parity rules
- [SYNC-AND-STORAGE.md](./SYNC-AND-STORAGE.md) — Delta sync lifecycle, manifests, 3-way reconciliation, and conflict resolution
- [BACKUP-AND-RECOVERY.md](./BACKUP-AND-RECOVERY.md) — Independent `.finman` backups, SQLite `VACUUM INTO`, and native snapshot recovery
- [DEVELOPMENT.md](./DEVELOPMENT.md) — Local setup, tooling versions, and rebuild guide
