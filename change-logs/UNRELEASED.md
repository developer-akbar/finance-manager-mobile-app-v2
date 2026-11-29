# FinMan — Unreleased / Current Development (Post-`v2.2.1.4`)

> **Date Window**: 14 August 2026 – 29 November 2026 (`main` through commit `40d6734`)  
> **Release Note**: No new Git tags were cut after `v2.2.1.4` (various merged PRs/branches referenced internal milestones such as `v2.3.0`, `v2.4.0`, and `Cloud Sync v2/v3`). All post-`v2.2.1.4` changes verified against Git history and the current codebase are grouped here chronologically by domain without inventing release tags.

---

## 1. Navigation, UI/UX Modernization & Dashboard (`Aug 14 – Nov 29, 2026`)

- **Modern Responsive Shell (`7c49d16`, `e204c1b`, `f9e0b30`, `4076990`)**: Responsive desktop collapsible sidebar, 7-column desktop transaction table layout, dark/light theme toggle, 6 header accent colors synced to Android status bar (`StatusBarThemePlugin`), and relative `rem` typography scaling.
- **Dashboard Intelligence Redesign (`da9448b`, `d24eae6`, `2246b76`, `0fb427a`)**:
  - Financial intelligence cards, overdue credit card notification actions (`Paid` / `Dismiss`), portfolio valuation summary & shortcuts, and unified FAB layout.
  - Derived **Income Milestones** engine (`milestones.js`: 9 milestones from `₹1K` to `₹100Cr`).
  - Removed the older **Cash Flow** screen (`93635cb`).
- **Calendar Jump-to-Date & Navigation Polish (`878c12c`, `de35689`, `18de817`, `ef76b6e`)**:
  - `CalendarDatePicker` jump-to-date control inside Transactions, standardized `<BackButton />`, selected date label timeout cleanup, and hardened Android 5-tier hardware back button hierarchy (`app/BackButton` + sub-screen intercepts).
- **Keyboard & Mobile Viewport Ergonomics (`5105be5`, `bd2eba2`)**: Android landscape safe-area handling, arrow/Enter suggestion keyboard navigation (`keyboardNav.js`), and touch numeric auto-select.
- **Settings Screen Note**: Sidebar shows `v2.2`; About card shows `v2.2.1.3`; Recurring Manager focuses specifically on **Repeat rules** (`r.rule_type === 'repeat'`) since instalments are pre-created as individual ledger rows.

---

## 2. Investment Portfolio, Accounting & Market Valuations (`Aug 17 – Nov 15, 2026`)

- **Dedicated Investment Ledger & Portfolio View (`b35023f`, `250c981`, `8aaf9b0`, `0c6f812`, `1ddf116`, `b6e3cc6`, `0a84655`)**:
  - Added `investment_transactions`, `brokerages`, and `investment_plans` tables alongside sub-account (`sub_accounts`) support for multi-platform holdings (`Zerodha`, `Groww`, `ETMoney`).
  - Separated brokerage cash ledgers, position ledgers, realized vs. unrealized P&L, and active vs. redeemed views.
  - Added **2-of-3** BUY/SELL auto-calculation (`0577d5b`), itemized brokerage/STT/stamp-duty/GST charge persistence (`826453a`), and `inv_charge_` separation from lifestyle expense totals (`57f1025`).
  - Added dynamic **XIRR** calculation (`596442c`), 1D change toggle (`49d5c7e`), and NAV working-day age badges (`23c6c40`).
- **Live Valuations & Historical Charts (`b6e3cc6`, `historicalAssetPriceService.js`, `valuationProvider.js`)**:
  - AMFI live/historical Mutual Fund NAV integration (`api.mfapi.in`) + NSE/BSE equity & ETF quotes via Yahoo Finance (`CapacitorHttp` on Android; `/api/yahoo` proxy via Vite/Vercel on Web).
  - Interactive `1M / 6M / 1Y / 3Y / 5Y / All` chart with real CAGR calculations and 4-hour cache (no synthetic prices).
- **CAS PDF & Brokerage Importers (`pdfParser.js`, `casParser.js`, `casAdapter.js`, `brokerageAdapters.js`, `c74a115`, `2a63030`)**:
  - Client-side offline CAMS / KFintech CAS PDF extraction (`pdfjs-dist`), folio & advisor platform resolution, zero cash-impact enforcement, and intra-file duplicate protection preserving repeated dividends/corporate actions.

---

## 3. Credit Cards, EMI Calculator & Financial Planning (`Nov 9 – Nov 22, 2026`)

- **Credit Card Fee Waiver Configurator & Tracker (`086d070`, `2fcb353`)**:
  - Added `feeWaiverEngine.js`, `feeWaiverStorage.js`, and `FeeWaiverTrackerSection.jsx` supporting `LIFETIME_FREE`, `FIXED_FEE`, and `THRESHOLD_WAIVER` structures over Anniversary/CY/FY/Custom cycles, hard vs. soft exclusion rules, manual overrides, and synced settings keys (`cc_fee_waiver_configs`, `cc_fee_waiver_history`, `cc_fee_waiver_overrides`).
- **EMI Calculator (`322ae27`)**:
  - Added `EmiCalculator.jsx`, `emiCalculator.js`, `emiStorage.js`, and `emiShareReport.js` with reducing-balance schedule, optional 18% GST on interest, upfront processing fee + GST, penny-rounding convergence, local saved calculations CRUD, and shareable amortization reports.
- **Accounts Drill-Down Enhancements (`1fa7575`, `039d550`, `5c7554a`)**: Sticky headers, account-scoped search, non-blocking paginated `All` period loading (100-row batches), and inverted positive-magnitude debt curves for Credit Card charts.
- **Bookmarks Workspace (`826453a`)**: Top-level/desktop Bookmarks view & `transaction_bookmarks` table for saved transaction & brokerage templates.

---

## 4. Stock Inventory, Pantry Tracker & Debt Tools (`Aug 14 – Nov 1, 2026`)

- **Stock Inventory / Pantry System (`1d54781`, `b9c3e77`, `78f7fc0`, `2ebb27f`, `2f429a8`, `75bf949`)**:
  - Added `inventory` table (`Pack Size`, `Parts`, `Original/Discounted Price`, physical unit parsing, vulgar fraction display, lifetime savings stats).
  - Consume / Lend / Instalment usage modal with automatic **FIFO batch rollover** (`#stock_ref_<id>:<qty>`), exact batch restore on transaction deletion, and internal `#stock*` suggestion suppression.
  - **Stock Activity History Drawer & Safeguards (`ffdfaab`, `41d71fc`, `4eb5550`)**: Chronological running physical quantity history drawer per item, packaging unit normalization across edits, and cross-product ref mismatch guard.
- **Stock Lending Debt Reconciliation (`32fc234`) & Person-Scoped Debt Tracker (`4151074`, `7e72a53`)**:
  - Strict separation of physical stock loans (`FromAccount='Stock'` to `Lend`, `#stock_debt_ref_`) vs. ordinary Cash/Bank loans, plus individual debt item return tagging.

---

## 5. Cloud Sync v3 Delta Engine, Native Snapshot Recovery & Reliability (`Sep 13 – Nov 15, 2026`)

- **Vercel Web Hosting & CORS Proxies (`9e862e5`)**: Added `vercel.json` with SPA rewrites and `/api/yahoo` + `/api/yahoo2` proxy endpoints.
- **Cross-Environment Transaction Clipboard Sync (`b70520e`)**: `TransactionSyncModal.jsx` + `finmanPayload.js` for copy/paste multi-transaction transfer between Android and Web.
- **Google Drive Cloud Sync v2 -> v3 Delta Architecture (`9ff6546`, `3b62d23`, `a28ee44`, `05dbd50`, `17d4f9f`, `4921df7`, `0f5ae34`)**:
  - Added single-transaction `atomicMutation.js` + `IDB_VERSION = 17` schema (adding `sync_tombstones`, `sync_delta_queue`, `sync_local_state`, `sync_staged_packages`, `sync_staged_events`, `sync_peer_state`, `sync_process_locks`, `sync_conflicts`).
  - Zero-knowledge client-side `PBKDF2-HMAC-SHA256` + `AES-256-GCM` encryption over Google Drive `appDataFolder`.
  - Bidirectional background delta push/pull, RFC 8785 canonical SHA-256 checksums (`canonicalEntity.js`), sequence gap protection, cooperative locks, `ConnectedDevicesCard` (peer watermarks, counts, Drive-synced nicknames), interactive 3-way conflict resolution UI, and acknowledged delta pruning (`a6adcb9`).
  - Device-local `theme` exclusion from `SYNCED_SETTINGS_WHITELIST` (`6195ad1`).
- **Google OAuth Hardening (`4457886`, `6e1e0ed`, `b938e63`, `GoogleAuthBridgePlugin.java`)**: Native Android Google Play Services Auth plugin, Web GIS + PKCE client configuration, persistent Sync PIN session (`bae2d23`), and native screen wakelock.
- **Memory-Safe Android Native Snapshot Recovery (`4c51f37`, `ad8bd3e`, `snapshotDeviceImport.js`, `snapshotPromotion.js`, `snapshotRollback.js`)**:
  - Added `NativeSnapshotRecoveryPlugin.java` to stream, PBKDF2+AES-GCM decrypt, validate, and stage multi-MB Drive `.finman` snapshots into SQLite natively without WebView OOM crashes.
  - Added pre-replacement durable local backup & automatic rollback safeguards, legacy device audit attribution (`c1ccea5`, `legacyDeviceAuditMigration.js`), and Transaction ID search + Debug copy (`710e834`).
  - Removed blocking recovery lock banner (`740c42f`) so background sync remains active automatically.
- **IndexedDB Stability Fix (`7340155`)**: Fixed `parseWhere` `1=1` tautology edge case in Web IndexedDB queries.
