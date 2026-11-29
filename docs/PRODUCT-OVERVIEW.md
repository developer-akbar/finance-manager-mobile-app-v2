# FinMan — Product Overview

> **Scope & Status Note**: This document reflects the actual FinMan codebase on `main` (commit `40d6734`, 29 November 2026). Metadata across version strings is currently out of sync in code (`package.json` reports `2.2.1.1`, Settings About displays `v2.2.1.3`, and the desktop sidebar displays `v2.2`, while development has progressed substantially beyond `v2.2.1.4`).

---

## 1. Original Problem Statement

Conventional consumer expense trackers break down once personal finances move beyond simple cash/UPI logging:

1. **Broken Transfer & Credit Card Accounting**: Basic apps treat credit card payments or internal bank transfers as expenses/income, distorting monthly spending, net worth, and statement-cycle obligations.
2. **No Investment vs. Cash Ledger Separation**: Mixing equity trades, mutual fund SIPs/redemptions, and brokerage fees with everyday expenses skews lifestyle burn rates and loses lot-level cost basis, brokerage charges, and XIRR performance.
3. **Opaque Household / Consumable Stock Spend**: Buying groceries, bulk staples, or supplies creates a one-time outflow without tracking remaining physical units, FIFO consumption cost, or lent physical stock.
4. **Cloud Lock-In vs. Single-Device Vulnerability**: Pure cloud apps monetize or control user data on vendor servers, whereas pure local apps risk total data loss on phone loss or browser storage clears — and fail when switching between phone and desktop.
5. **India-Specific Workflows Ignored**: Indian financial workflows require Indian Numbering (`Lakhs`/`Crores` in `₹`), April–March Financial Year (`FY`) reporting, AMFI/CAMS/KFintech CAS PDFs, Zerodha/Groww tradebooks, Indian bank/credit card SMS alerts, credit card billing cycles, and annual fee-waiver threshold tracking.

---

## 2. Product Vision & Objectives

FinMan ("Personal Finance Manager") is an **offline-first, privacy-respecting, multi-platform personal finance system** designed to run natively on Android and across desktop/mobile web browsers while enabling **optional, zero-knowledge end-to-end encrypted multi-device synchronization** via the user's own Google Drive `appDataFolder`.

Core objectives derived from the current implementation:

- **Local Source of Truth**: Every mutation is persisted immediately to the local database (SQLite WAL on Android, IndexedDB on Web) with zero network dependency for daily logging or analytics.
- **Double-Entry Clarity Without Accounting Friction**: Transfers, credit card repayments, split transactions, loans/borrowings, and investment purchases/redemptions keep account balances, net worth, and spending metrics mathematically consistent.
- **Zero-Knowledge User-Owned Sync**: When enabled, deltas and snapshots are encrypted client-side with a user-chosen Sync PIN (`PBKDF2-HMAC-SHA256` + `AES-256-GCM`) before upload to the user's private Google Drive app folder.
- **Single-Ledger Reconstruction from Heterogeneous Sources**: Ingest legacy Money Manager (Android) XLS/CSV exports, FinMan `.finman` encrypted backups, CAMS/KFintech CAS PDFs, Zerodha/Groww/ETMoney CSV/XLSX statements, SMS/UPI notifications, and cross-device clipboard payloads.

---

## 3. Intended Users & Primary Use Cases

| Persona / Use Case | How FinMan Serves It |
|---|---|
| **Individual / Household Budgeter** | Tracks daily expenses/income across cash, bank wallets, and credit cards with category budgets, custom cycle start dates, repeat/instalment rules, and WhatsApp/bank SMS paste-to-log. |
| **Credit Card Optimizer** | Monitors billing-cycle `Balance Payable` vs. unbilled `Outstanding`, 7-day due-date alerts, annual fee-waiver spend thresholds (with automatic fee/refund/transfer exclusions), card category rewards, and EMI amortization schedules with GST. |
| **DIY Retail Investor (India)** | Tracks Indian Equities (NSE/BSE), ETFs, Mutual Funds, and SIP Investment Plans across multiple brokerages/platforms (`Groww`, `Zerodha`, `ETMoney`, etc.), with FIFO cost basis, separated investment charges, live NAV/LTP fetching, and historical CAGR/XIRR charts. |
| **Shared-Household / Pantry & Lending Tracker** | Manages household consumable stock (`Stock` account + physical package/part units + FIFO rollover consumption + physical stock lending) and monetary friend/family lending (`Lend`/`Borrow` FIFO reconciliation + Splitwise-style group trips). |
| **Multi-Device User (Android + Desktop Browser)** | Logs expenses on mobile on the go and analyzes portfolios, custom Excel reports, or imports statements on desktop web via automatic Google Drive delta sync or quick clipboard transfer. |

---

## 4. What Makes FinMan Different from a Basic Expense Tracker

| Capability | Basic Expense Tracker | FinMan |
|---|---|---|
| **Storage Engine** | Vendor server or simple JSON/localStorage | Dual storage parity: native SQLite (`WAL` mode) on Android and IndexedDB (`v17`, 23 stores) with a shared SQL-like query/atomic-mutation engine on Web |
| **Credit Cards** | Flat negative account balance | Full billing cycle computation (`ccCycleForDate`), statement `Balance Payable` vs. current `Outstanding`, 7-day due alerts, paid/dismiss tracking, and rule-based Fee Waiver engine |
| **Investments** | Manual asset value edits | Dedicated `investment_transactions` & `brokerages` ledgers, 2-of-3 Buy/Sell auto-math, separated `inv_charge_` brokerage fee rows, FIFO lot accounting, CAMS/KFintech PDF parsing, AMFI & Yahoo live pricing, XIRR/CAGR |
| **Pantry / Inventory** | Not supported | Physical batch tracking (`#stock`), multi-batch FIFO consumption (`#stock_ref_<id>:<qty>`), packaging-unit normalization, vulgar fraction display, lifetime savings, and stock-lending debt tracking (`#stock_debt_ref_`) |
| **Sync Privacy** | Cleartext vendor DB or none | Client-side `PBKDF2` (100,000 iterations) + `AES-256-GCM` encrypted delta packages & snapshots stored in the user's own Google Drive `appDataFolder` |
| **Offline Continuity** | Read-only or broken offline | Full offline read/write, monotonic local delta queueing, tombstone deletion tracking, background-safe sync scheduling on reconnect |
| **Import Ecosystem** | Generic CSV | RFC 4180 CSV, Money Manager HTML-as-XLS (with Indian `dd/mm/yyyy` date preservation), FinMan JSON/`.finman` encrypted backups, CAS PDF (`pdfjs-dist`), Zerodha/Groww tradebooks |

---

## 5. Supported Platforms & Current Operating Modes

### Supported Platforms

1. **Android Native App (Capacitor)**
   - Package ID: `com.akbar.finman` (`capacitor.config.json`)
   - SDK Target: `minSdkVersion = 24` (Android 7.0+), `compileSdkVersion = 36`, `targetSdkVersion = 36`, Java 17
   - Storage: `@capacitor-community/sqlite` (`WAL` mode) + native recovery staging plugin (`NativeSnapshotRecoveryPlugin.java`)
   - Security & Integrations: `@capgo/capacitor-native-biometric` (fingerprint/Face ID), Google Play Services Auth (`GoogleAuthBridgePlugin.java`), hardware back button 5-tier navigation, safe-area & status bar theming (`StatusBarThemePlugin`).
2. **Web / Desktop Application (Vite SPA + Vercel)**
   - Built with React 18 + Vite 5 (`npm run dev` / `npm run build`)
   - Deployable statically or via `vercel.json` (which provides `/api/yahoo` and `/api/yahoo2` CORS proxy rewrites for equity pricing and SPA fallback)
   - Storage: Browser IndexedDB (`finman_v2`, schema version `17`) + `localStorage` for fast device-local UI caches and Sync/Group settings.

### Operating Modes

1. **Pure Local / Offline Mode (Default out of the box)**
   - No Google account or network sign-in required.
   - Fresh installs seed 5 Account Groups, 12 Default Accounts, 12 Expense Categories, and 4 Income Categories (`src/database/defaults.js`), unless suppressed during a cloud restore/bootstrap.
   - Optional market price lookups (`api.mfapi.in` / Yahoo Finance) and encrypted file backups (`.finman`, CSV, JSON) operate independently of Google Drive.
2. **Cloud-Synced Multi-Device Mode (Optional Opt-In)**
   - Links a Google account (`drive.appdata` OAuth scope) and sets a user-controlled Sync PIN.
   - Automatically queues local mutations as canonical deltas (`deltaSyncCoordinator.js`), exchanges encrypted delta packages across registered devices, detects conflicts (`sync_conflicts`), and supports fresh-device cloud snapshot restore.

---

## 6. Feature Maturity Boundary (Actual Code Verification)

To keep documentation strictly accurate against `main`:

- **Fully Implemented & Active**: Core ledger, transfers, recurring/instalments, accounts & CC billing cycles, CC fee-waiver tracker, EMI calculator, stock inventory & stock lending debt, investment portfolio & live valuations, bookmarks, dashboard analytics & milestones, categories & budgets, encrypted `.finman`/JSON/CSV/XLS backup & restore, SMS parser, clipboard transaction copy/paste sync, Google Drive Cloud Sync v3 (delta sync + snapshot restore), App PIN & biometric unlock, Dark/Light themes.
- **Implemented with Device-Local Storage Caveats**:
  - **Group Splits & Trips** (`GroupSplitManager.jsx`) stores groups in `localStorage` (`finman_shared_groups`) rather than SQLite/IDB, so group split records do not participate in Google Drive Cloud Sync or `.finman` DB backups.
  - **Saved EMI Calculations** (`emiStorage.js`) persists to `settings` with `suppressDeltaQueue: true` plus `localStorage` mirror, making saved EMI scenarios device-local.
  - **Theme Preference** (`theme`) is intentionally device-local and excluded from `SYNCED_SETTINGS_WHITELIST`.
- **Removed / Deprecated**:
  - **Cash Flow feature** was removed in commit `93635cb` (2026-09-22).
- **Not Present on `main` (Experimental Branches Only)**:
  - **AI / LLM integrations**: OpenAI/local-AI work exists only on unmerged branches (`feature/openai-poc`, `feature/local-ai-d5`). There is no OpenAI, Anthropic, or local LLM code on `main`.
  - **User-facing Recovery Lock Banner**: Recovery lock primitives remain in `src/services/recoveryLock.js`, but runtime checks were neutralized in commit `740c42f` so `isRecoverySafetyLocked()` returns `false` and background sync is unblocked.

---

## Related Documents

- [README.md](../README.md) — Project entry point & quickstart
- [FEATURES.md](./FEATURES.md) — Complete module-by-module feature inventory
- [ARCHITECTURE.md](./ARCHITECTURE.md) — System architecture, storage abstraction, and data flows
- [BUSINESS-RULES.md](./BUSINESS-RULES.md) — Financial formulas, accounting rules, and invariants
