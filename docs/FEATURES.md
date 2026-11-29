# FinMan — Complete Feature Inventory

This document catalogs every feature verified in the FinMan codebase (`src/` and `android/`), organized by functional area, UI location, and implementation status.

---

## 1. Navigation & Workspace Shell

- **9 Top-Level Views** (`src/App.jsx`, `src/contexts/AppContext.jsx`):
  - `dashboard`, `transactions`, `portfolio`, `bookmarks`, `accounts`, `categories`, `analytics`, `settings`, `cloud_sync`.
- **Responsive Navigation Chrome** (`src/components/Layout/Layout.jsx`):
  - **Desktop / Tablet Sidebar** (`DESKTOP_NAV`, collapsible with `FinMan` branding and inline theme toggle): Dashboard, Transactions, Portfolio, Bookmarks, Accounts, Categories, Analytics, Settings.
  - **Mobile Bottom Bar** (`MOBILE_NAV`, 5 tabs + floating action controls): Home (`dashboard`), Trans. (`transactions`), Accounts (`accounts`), Categories (`categories`), Settings (`settings`). Secondary tools (`portfolio`, `bookmarks`, `analytics`, `cloud_sync`) are accessed via Dashboard shortcuts, header pills, Accounts, or Settings.
- **Global Live Sync Pill (`GlobalSyncBadge.jsx`)**: Persistent status indicator displaying Sync Off, Sync Locked, Conflicts, Setting Up, Setup Required, Syncing, Sync Paused (Gap), Sync Alert, Pending Upload (`N Waiting`), or Synced; tapping navigates directly to `cloud_sync`.
- **Android Hardware Back Button 5-Tier Hierarchy** (`src/App.jsx`): Handles modals/drawers first -> `backInterceptRef` sub-screens -> active `viewParams` drill-downs -> navigating back to `dashboard` -> double-tap to exit app.
- **Scroll-to-Top Floating Button**: Appears automatically on scrollable lists (`Layout.jsx`).

---

## 2. Dashboard & Financial Intelligence

Implemented in `src/components/Dashboard/Dashboard.jsx` and `src/components/Dashboard/useDashboardAnalytics.js`:

- **Net Worth Hero Card**: Real-time net worth calculation across accounts with one-tap **Privacy Hide/Show** toggle (`₹••••`).
- **Period Navigation & Summary Metrics**: Interactive period switcher with swipe support, showing Income, Expense, Net Balance, Saving Rate, and Expense Structure breakdown (`Recharts`).
- **Overdue & Upcoming Credit Card Alerts**: Computes credit card payment due status using billing cycles (`ccNextDueDate`, `ccDaysUntilDue`); surfaces actionable banners (`Paid` quick transfer or `Dismiss` until next cycle).
- **Quick Access Shortcuts**: Direct jumps to **Portfolio**, **Stock Inventory**, **Card Perks / Optimizer**, **Debt Tracker**, and **EMI Calculator**.
- **Income Milestones (`src/utils/milestones.js`)**: Purely derived, read-only single-pass cumulative income achievements across 9 thresholds (`₹1K`, `₹10K`, `₹1L`, `₹10L`, `₹1Cr`, `₹2Cr`, `₹5Cr`, `₹10Cr`, `₹100Cr`), displaying unlock date and triggering transaction.
- **Category Budgets Preview & Top Spend Highlights**.
- **Backup Due Reminder Banner** (`useDueAlertState.js`): Alerts when scheduled local backup interval is overdue.

---

## 3. Transactions Ledger & Entry System

Implemented in `src/components/Transactions/Transactions.jsx`, `AddTransaction.jsx`, `TransactionSyncModal.jsx`:

- **4 Transaction Types**:
  1. **Expense**: Deducts from source account (`FromAccount`), maps to `Category` / `Subcategory`.
  2. **Income**: Credits destination account (`FromAccount`), maps to `Category` / `Subcategory`.
  3. **Transfer**: Moves money from `FromAccount` to `ToAccount` (supports same-account or inter-account transfers, credit card bill payments, and wallet top-ups).
  4. **Investment (`BUY` / `SELL`)**: Creates rich investment entries stored in `investment_transactions` with Security Symbol/ISIN, Asset Type, Units/Quantity, Unit Price, Brokerage/Platform, and 2-of-3 auto-calculation (`Amount`, `Units`, `Price`).
- **Linked Brokerage / Investment Charges (`inv_charge_`)**: Brokerage, STT, stamp duty, GST, and SEBI fees recorded during equity BUY/SELL entries are stored cleanly as linked companion charge records so portfolio cost basis vs. lifestyle expenses remain uncorrupted.
- **Split Transactions**: Supports multi-line split items within a single transaction entry and preserves split navigation/descriptions.
- **Add / Edit / Copy / Delete Workflows**:
  - **Continue & Copy Modes**: Rapid multi-transaction entry without closing the form.
  - **Smart Chip Grid Pickers (`PickerSheetInline`)**: Displays Recent 5 picks at the top, full drag-ordered chip grid below, keyboard arrow/Enter support, and deep-link directly to Settings reorder screens.
  - **Note Autocomplete (`NoteAutocompleteInput`)**: Contextual suggestions stripping `(x/n)` instalment suffixes and suppressing internal `#stock*` system tags.
  - **SMS / UPI Paste Parser (`src/utils/smsParser.js`)**: Parses pasted Indian bank, UPI, and credit card SMS alerts (including Amazon Pay / ICICI card patterns & configurable last-4-digit card matching) to prefill Amount, Type, Account, Note, Date, and Tags.
  - **Warranty & Receipt Metadata**: Optional `warranty_expiry`, `serial_no`, and compressed `receipt_image` attachment directly on transactions.
  - **Save / Prefill from Bookmarks**: Log from templates or save the current entry as a reusable bookmark.
- **Repeat & Instalment Rules (`Rep/Inst` 3-step Wizard)**:
  - **Instalments** (Expense): Split total amount across months/days in `On date` or `Start of month` mode, pre-creating sibling transactions tagged `(1/N)…(N/N)` with remainder absorbed by final part. Editing non-amount fields propagates across siblings; deleting offers single-part vs. entire-series removal.
  - **Repeat** (Expense/Income/Transfer): Frequencies (`Daily`, `Weekly`, `Every 2 weeks`, `Monthly`, `Every 3 months`, `Every 6 months`, `Annually`) evaluated at app startup via `processDueRepeat`.
- **Ledger Navigation, Search & Bulk Operations**:
  - **Calendar Date Picker (`CalendarDatePicker.jsx`)**: Jump directly to any date in the transaction timeline.
  - **Advanced `SearchView`**: Filter by query text (including exact or partial **Transaction ID search**), Account, Category, Date Period (`Weekly`, `Monthly`, `Yearly`, `FY`, `CC Cycle`, `Custom`, `All`), and Amount Range; inspect full debug metadata (including Device Audit provenance and one-tap Copy Txn ID).
  - **Non-Blocking `All` Period Pagination**: Batched rendering (100 transactions per incremental scroll slice) in account drill-downs.
  - **Multi-Select Mode**: Long-press or toggle multi-select to compute live selected sums (properly netting/handling transfers and investment rows) or bulk delete.
- **Cross-Environment Transaction Copy/Paste Sync (`TransactionSyncModal.jsx`, `finmanPayload.js`)**: Copy one or multiple transactions as a structured `.finman` clipboard text payload and paste-import on another device (Android ↔ Web) without waiting for cloud sync.

---

## 4. Accounts, Subaccounts, Credit Cards & Stock Inventory

Implemented in `src/components/Accounts/` (`Accounts.jsx`, `AccountDetail.jsx`, `StockManager.jsx`, `StockActivityDrawer.jsx`, `CardOptimizer.jsx`, `FeeWaiverTrackerSection.jsx`) and `src/components/Dashboard/EmiCalculator.jsx`:

- **Account Hierarchy & Groups**: Collapsible/accordion account groups (5 default groups seeded; fully customizable with drag ordering). Supports individual `sub_accounts` (e.g., multiple demat/MF folios inside `Share Market` or `Liquid Mutual Funds`) and legacy brokerage migration.
- **Account Drill-Down (`AccountDetail.jsx`)**:
  - Running post-transaction balance displayed chronologically (`Balance ₹X`) in account ledger.
  - Transfers rendered naturally as credits (`In`) or debits (`Out`) relative to the viewed account.
  - Period-aware 6-month balance chart (`Recharts`), with inverted positive-magnitude debt curves specifically for Credit Card presentation while keeping underlying liability signs intact.
- **Credit Card Billing Cycle Engine**:
  - Configurable `billing_day` and `due_day` per credit card account plus `cardLast4` digits for SMS matching.
  - Computes **Balance Payable** (previous billed cycle net of payments) vs. **Outstanding** (unbilled current cycle) and `CC Cycle` period filter tab.
- **Credit Card Fee Waiver Configurator & Tracker (`FeeWaiverTrackerSection.jsx`, `feeWaiverEngine.js`)**:
  - Per-card configuration supporting `LIFETIME_FREE`, `FIXED_FEE`, and `THRESHOLD_WAIVER`.
  - Tracks qualifying spend over Anniversary, Calendar Year, Financial Year (`Apr–Mar`), or Custom dates.
  - Automatically classifies transactions into Eligible Spend vs. Exclusions (bill payments, reversals, transfers-in, interest, annual/late fees, cash advances, cashback/rewards), while allowing manual user overrides on soft exclusions.
  - Persists historical cycle records (`cc_fee_waiver_history`) and supports synced config overrides.
- **Card Optimizer / Card Perks (`CardOptimizer.jsx`)**: Suggests the best credit card by spend category based on configured rewards/perks and fee-waiver progress.
- **EMI Calculator (`EmiCalculator.jsx`, `emiCalculator.js`, `emiStorage.js`)**:
  - Reducing-balance EMI computation, 1–600 month tenure, optional 18% GST on interest, configurable processing fee + 18% GST, full monthly amortization schedule table, saved scenario CRUD (`Edit`/`Delete`), and shareable text/HTML report (`emiShareReport.js`).
  - *Note*: Saved EMI calculations are stored locally (`settings` with `suppressDeltaQueue: true` + `localStorage`).
- **Stock Inventory / Pantry Tracker (`StockManager.jsx`, `StockActivityDrawer.jsx`, `inventory.js`, `stockLendingDebt.js`)**:
  - See [docs/stock_inventory_guide.md](./stock_inventory_guide.md) for usage walkthrough and [docs/BUSINESS-RULES.md](./BUSINESS-RULES.md) for exact FIFO/unit rules.
  - Purchase batches with Pack Size, Package Unit, Physical Parts (`parts`), MRP/Original Price, Discount, Lifetime Purchase Savings stats.
  - Consume / Lend / Instalment usage modal with automatic FIFO multi-batch rollover (`#stock_ref_<id>:<qty>`), vulgar fraction formatting (`1/2`, `3/4`, etc.), cross-product ref mismatch protection, Stock Activity History drawer per item, and Stock Lending Debt reconciliation (`#stock_debt_ref_`) for lent physical goods.

---

## 5. Investments & Portfolio Dashboard

Implemented in `src/components/Accounts/InvestmentsPortfolio.jsx` (and `src/components/Accounts/Portfolio/*`), `src/components/Investments/`, `src/hooks/usePortfolio.js`, `src/utils/brokerageAccounting.js`, `src/utils/mutualFundPositionEngine.js`, `src/utils/portfolioAggregation.js`, `src/utils/valuationProvider.js`, `src/services/historicalAssetPriceService.js`:

- **Asset Classes Supported**: Indian Mutual Funds (AMFI scheme mapping), Indian Equities (`NSE` `.NS` / `BSE` `.BO`), ETFs (`GOLDBEES`, `SILVERBEES`, etc.), and Investment Plans / SIP definitions (`investment_plans`).
- **Brokerage & Platform Accounting**: Tracks positions per brokerage/platform (`sub_accounts` / `brokerages`), separating brokerage cash ledger, position lots, realized P&L (FIFO lot selling), unrealized P&L, and separated investment charges.
- **Active vs. Redeemed Holdings**: Displays holdings table with Invested Value, Current Value, Total P&L, 1D Change toggle, Portfolio **XIRR** (calculated dynamically via Newton-Raphson / bisection solver), and Investment Age (NAV working-day cut-off aware).
- **Live Market Valuations & Historical Performance**:
  - Mutual Funds fetched live from `https://api.mfapi.in/mf/{schemeCode}`.
  - Equities/ETFs fetched from Yahoo Finance (`v8/finance/chart`) via native `CapacitorHttp` on Android and `/api/yahoo` or `/api/yahoo2` proxy rewrites on Web/Vercel.
  - Interactive Historical Asset Performance chart (`1M`, `6M`, `1Y`, `3Y`, `5Y`, `All`) with real CAGR calculations and 4-hour `sessionStorage` + memory cache (never synthesizes missing market dates).
- **Automated Statement & Tradebook Imports**:
  - **CAMS / KFintech CAS PDF Import** (`pdfParser.js` + `casParser.js` + `casAdapter.js`): Offline PDF extraction via `pdfjs-dist`, multi-folio/advisor platform resolution (`Groww`, `ETMoney`, `Zerodha`, etc.), closing-unit reconciliation, zero bank cash-impact enforcement.
  - **Brokerage Tradebooks** (`brokerageAdapters.js`): Zerodha / Groww CSV & Excel tradebook ingestion with deterministic hashing and intra-file duplicate distinction (preserving valid repeated dividends/corporate actions).

---

## 6. Categories, Bookmarks, Budgets & Analytics

- **Categories (`src/components/Categories/Categories.jsx`)**: Expense and Income category/subcategory drill-downs, percentage contribution badges, custom sort order, search, and multi-select.
- **Bookmarks (`src/components/Bookmarks/Bookmarks.jsx`)**: Dedicated top-level/Settings view for saved transaction templates (including brokerage/security templates for quick investment logging), single-tap instant execution or Edit-Before-Save prefill.
- **Budgets (`budgets.js`, `Settings.jsx` BudgetsManager)**: Category-level monthly/yearly budgets with custom `budget_start_day` (salary-cycle support) and color-coded utilization bars.
- **Analytics & Reports (`src/components/Analytics/Analytics.jsx`, `src/components/Reports/ReportGenerator.jsx`)**: Monthly/Yearly average burn cards, highest spending month callouts, year-over-year comparison table, and custom filtered **Excel (`.xlsx` via SheetJS) / CSV Report Generator**.

---

## 7. Power Tools (Debt, Group Splits, Warranty Locker)

- **Debt Tracker (`DebtTracker.jsx`, `debtTrackerUtils.js`)**: Tracks personal lending & borrowing (`Lend` / `Borrow` categories/accounts), enforces strict person-scoped filtering, links repayments via FIFO settlement, supports one-tap individual item return tagging, and integrates physical stock lending separation (`stockLendingDebt.js`).
- **Group Splits & Trips (`GroupSplitManager.jsx`, `debtSimplifier.js`)**: Splitwise-style group expense ledger with equal/custom splits, greedy min-cash-flow **Debt Simplifier**, individual member balances, and printable PDF settlement slips.
  - *Implementation Caveat*: Persists exclusively in `localStorage` (`finman_shared_groups`), separate from SQLite/IDB and Cloud Sync.
- **Warranty & Receipts Locker (`WarrantyLocker.jsx`)**: Surfaces transactions carrying warranty expiry dates, serial numbers, or uploaded receipt images, with expiration countdown alerts.

---

## 8. Settings, Data Management, Security & Cloud Sync

Implemented in `src/components/Settings/Settings.jsx`, `CloudSyncManager.jsx`, `ConnectedDevicesCard.jsx`, `PinLock.jsx`:

- **Profile & Security (`ProfileManager`, `PinLock.jsx`)**:
  - Edit display profile name and currency symbol (`₹` default).
  - App Lock PIN (`4+` digits) with 5-attempt 30-second lockout and native Fingerprint/Face ID unlock (`@capgo/capacitor-native-biometric` on Android).
  - *Note on PinLock trigger*: UI helper copy in `Settings.jsx` still mentions idle seconds (`pinIdleSeconds: 10`), whereas actual runtime enforcement in `PinLock.jsx` locks **when the app is backgrounded/hidden for >= 5 seconds** (`document.visibilityState === 'hidden'` or Capacitor `appStateChange`).
- **Appearance (`AppearanceManager`)**: Light & Dark theme toggle (intentionally **device-local**, excluded from cloud sync), 6 Header Accent Colors, Font Size (`small`/`medium`/`large`/`xlarge`), Content Font Data Weight (`light`/`regular`/`bold`), Font Family (`Sora`, `Plus Jakarta Sans`, `Inter`, `Roboto`, `System Default`), and `Show Description` toggle.
- **Data Management (`DataManager`)**:
  - Manual and scheduled backups (**Encrypted `.finman`**, Full JSON, RFC 4180 CSV, Excel XLS).
  - Multi-format import (`analyseImport` preview + `Merge` vs. `Override` mode + duplicate detection + progress indicator + cancellation).
  - Tags & Hashtags manager (inspect, rename, bulk clean hashtags across transactions, hiding internal `#stock*` tags).
  - Orphan account cleanup and full Wipe All Data option.
- **Cloud Sync (`CloudSyncManager.jsx`, `ConnectedDevicesCard.jsx`)**:
  - Google Account sign-in (Web GIS SDK, Web PKCE Desktop fallback with configurable client ID, or Android Native Play Services via `GoogleAuthBridgePlugin`).
  - Sync PIN setup & encrypted Google Drive `appDataFolder` bootstrap.
  - Automatic background delta sync triggered by mutations, visibility resume, auth restore, and manual `Sync Now` / `Force Push` / `Restore` actions.
  - Connected Devices inspection (device names/nicknames stored locally + in Drive, peer watermarks, transaction counts per device, stale/test device removal).
  - Interactive Conflict Resolution Center (`sync_conflicts`) for reviewing field-by-field local vs. remote diffs (`entityDiff.js`, `conflictFormatter.js`) and choosing Keep Local / Accept Remote.
