# Changelog

All notable changes to **FinMan** are documented chronologically here, with detailed release-level notes linked under [`change-logs/`](./change-logs/).

> **Versioning & History Note**:
> Historical changelogs cover `v2.2.1.0` through `v2.2.1.4` (up to August 2026). Subsequent development from **14 August 2026 through 29 November 2026** (`main` commit `40d6734`) was merged across feature branches without cutting Git release tags (`package.json` still lists `2.2.1.1`, `Settings.jsx` About lists `v2.2.1.3`, and `Layout.jsx` prints `v2.2`). Those verified post-`v2.2.1.4` changes are grouped accurately under **Unreleased / Current Development** below rather than inventing unverified release tags.

---

## [Unreleased / Current Development] — Post-`v2.2.1.4` (Aug 14 – Nov 29, 2026)

Comprehensive evolution into a multi-device encrypted personal finance, stock pantry, and investment portfolio platform. See full breakdown in [`change-logs/UNRELEASED.md`](./change-logs/UNRELEASED.md).

- **Cloud Sync v3 Delta Engine & Native Recovery**: End-to-end AES-256-GCM encrypted Google Drive `appDataFolder` delta sync, atomic SQLite/IndexedDB sequence queue (`IDB_VERSION = 17`, 23 stores), RFC 8785 canonical checksums, 3-way conflict resolution UI, connected devices watermarks/nicknames, native Android Play Services auth (`GoogleAuthBridgePlugin`), and memory-safe streaming decryption/SQLite staging (`NativeSnapshotRecoveryPlugin`).
- **Investment Portfolio & Market Intelligence**: Dedicated `investment_transactions`, `brokerages`, and `investment_plans` tables; CAMS/KFintech CAS PDF parser (`pdfjs-dist`) and Zerodha/Groww tradebook importers; FIFO realized P&L; separated brokerage charges; live & historical pricing from AMFI (`api.mfapi.in`) and Yahoo Finance (`/api/yahoo` Vercel/Vite proxy & `CapacitorHttp`); Portfolio XIRR & CAGR charts.
- **Credit Card & Financial Planning Tools**: Credit Card Fee Waiver Configurator & Tracker (`LIFETIME_FREE` / `FIXED_FEE` / `THRESHOLD_WAIVER`), Reducing-Balance EMI Calculator with optional 18% GST and saved scenario reports, Dashboard overdue payment `Paid`/`Dismiss` actions, and derived Income Milestones (`₹1K` → `₹100Cr`).
- **Stock Inventory / Pantry & Debt Tools**: Stock Inventory purchase/FIFO consumption rollover (`#stock_ref_<id>:<qty>`), vulgar fractions, Stock Activity History drawer, Stock Lending Debt separation (`stockLendingDebt.js`), Person-scoped FIFO Debt Tracker, Splitwise-style Group Splits & Trip Simplifier (`localStorage`), Warranty & Receipts locker, and SMS/UPI paste parser.
- **UI/UX, Search & Platform Additions**: Responsive desktop sidebar & 7-column ledger, Dark/Light device-local themes, 6 accent colors, Biometric unlock, Bookmarks, Split transactions, Calendar Jump-to-Date, Transaction ID search + Debug copy, Encrypted `.finman` backups, Cross-environment Clipboard Sync, and Vercel deployment support. *(Removed deprecated Cash Flow view on `2026-09-22`.)*

---

## [v2.2.1.4] — Repeat & Instalment Rules

**Details**: [`change-logs/v2.2.1.4.md`](./change-logs/v2.2.1.4.md)  
*(Historical August 2026 release note reconciled prior to `v2.3.0` power features — note minor update in current code: Settings `RecurringManager` filters to `repeat` rules only).*

- Expense Instalment splits (`On date` / `Start of month`) with proportional day math and bulk sibling non-amount edit propagation.
- Repeat Transaction schedules (`Daily` to `Annually`) processed automatically on launch (`processDueRepeat`).
- `recurring_rules` database table added (IndexedDB bumped to `v8` at the time) and included in backups.

---

## [v2.2.1.3] — Credit Card Billing Cycles & Smart Entry

**Details**: [`change-logs/v2.2.1.3.md`](./change-logs/v2.2.1.3.md) *(circa Mar 19–22, 2026)*

- Credit Card billing cycles (`settlement_date`, `payment_due_days`), Balance Payable vs. unbilled Outstanding tracking, `CC Cycle` period filter, and 7-day due alert indicators.
- Running balance display inside account transaction drill-downs, Recent-5 chip pickers, configurable content font weight, and scheduled backup reminder banner.
- RFC 4180 CSV parser rewrite & RFC 4180 export quoting.

---

## [v2.2.1.2] — Multi-Select, Native Exports & UX Fixes

**Details**: [`change-logs/v2.2.1.2.md`](./change-logs/v2.2.1.2.md) *(circa Mar 15–19, 2026)*

- Long-press Multi-Select mode with live summed totals across views.
- Capacitor-aware Android file export, Continue/Copy rapid transaction entry, Splash screen, hardware Back button modal fixes, and directional transfer rendering inside Account views.

---

## [v2.2.1.1] — Gestures, Hierarchy & Default Seeding

**Details**: [`change-logs/v2.2.1.1.md`](./change-logs/v2.2.1.1.md) *(circa Mar 14–15, 2026)*

- Monthly swipe gestures, tab double-tap scroll/view reset, default account/category auto-seeding, collapsible Account Groups accordion, and Android icon sizing fixes.

---

## [v2.2.1.0] — Initial Structured FinMan v2 Release

**Details**: [`change-logs/v2.2.1.0.md`](./change-logs/v2.2.1.0.md) *(circa Mar 13, 2026)*

- React 18 + Vite 5 + Capacitor Android SQLite / Web IndexedDB foundation, Dashboard Net Worth & Privacy Toggle, Money Manager HTML-as-XLS importer with Indian date preservation, Category drill-downs, Analytics, and App Background PIN Lock.
