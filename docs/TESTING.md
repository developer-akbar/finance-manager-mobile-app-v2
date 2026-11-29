# FinMan — Testing & Verification Guide

FinMan uses Node.js's built-in test runner (`node --test`) paired with `fake-indexeddb` so core database queries, atomic mutations, financial math engines, parsers, and cloud sync state machines run directly in Node without launching a browser or Android emulator.

---

## 1. Running the Test Suite

```bash
# Exact command configured in package.json (node --test src/tests/*.test.js)
npm test

# Run a single targeted test file
node --test src/tests/credit_card_fee_waiver.test.js
```

> **Note**: Node test execution runs against `fake-indexeddb` in memory and does not modify tracked source files or Git state.

---

## 2. Test Coverage Map (`109` Test Files in `src/tests/*.test.js`)

| Test Domain | Coverage Focus |
|---|---|
| **Database & Atomic Parity** | `atomicMutation`, IndexedDB SQL subset parser (`parseWhere`, `1=1` regressions), tombstone & delta queue sequence monotonicity, `brokerages` `UNIQUE(name)` constraints |
| **Financial & Account Math** | Account balance charts & CC inverted liability curves, CC billing cycle & fee waiver engine, EMI calculator + GST + rounding convergence, Dashboard net worth & overdue CC actions, Income milestones |
| **Transactions & Forms** | Recurring & instalment series generation/edits, Split transaction navigation & descriptions, Search by Transaction ID & focus restore, Multi-select netting with investment txns, CalendarDatePicker & jump-to-date, FinMan clipboard payload sync |
| **Investments & Valuations** | CAS PDF parser & adapter (Multi-folio, Franklin segregated redemption reconciliation), Zerodha/Groww tradebook FIFO accounting, 2-of-3 Buy/Sell math, Separated investment charges, Live valuation provider, Historical price CAGR, XIRR |
| **Stock Inventory & Debt** | Physical unit & vulgar fraction formatting, FIFO multi-batch rollover consumption, Cross-product reference mismatch guards, Stock Activity History drawer, Stock Lending Debt separation vs. Cash loans, Person-scoped FIFO Debt Tracker |
| **Imports & Encryption** | RFC 4180 CSV parser, Money Manager XLS Indian date parsing, PBKDF2 + AES-GCM backup crypto roundtrip |
| **Cloud Sync v3 & Recovery** | Google OAuth Web/PKCE & Native lifecycle isolation, Device Identity & Manifest compatibility derivation, Bootstrap lifecycle, Sequence gap detection, 3-Way Delta Reconciliation (`R01–R40`), Snapshot promotion/rollback, Native Snapshot Recovery staging |

---

## 3. Recorded Automated Test Results

- **Exact Command**: `npm test` (`node --test src/tests/*.test.js`)
- **Date Recorded**: **2026-11-29** (against `HEAD` `40d6734`, before concurrent uncommitted BCP/DRP workspace updates)
- **Scope**: **`109` test files** totaling **`1266` subtests** across **`8` top-level parent suites** (~37.7s duration)
- **Outcome**: **`1234` passed**, **`32` failed**, **`0` skipped**, **`0` cancelled**

### Known Failure Categories (`32` Failed Subtests / `8` Failing Assertions)

1. **Recovery Safety Lock & Native Recovery Suites (4 suites)**:
   - `FinMan - Phase B Recovery Pipeline & Phase A Recovery Lock Integration Suite`
   - `FinMan Phase B - Memory-Safe Snapshot v16 Native Recovery Pipeline`
   - `FinMan Phase A - Persistent Recovery Safety Lock Suite`
   - `FinMan Recovery Lock - 5 Fail-Closed Safety Guarantees`
   - *Context*: Commit `740c42f` modified `isRecoverySafetyLocked()` / `checkRecoverySafetyLockAsync()` in [`recoveryLock.js`](../src/services/recoveryLock.js) to return `false`, whereas these suites still assert fail-closed locking.
2. **Legacy Cloud Sync Protocol Suites (4 suites)**:
   - `Connected Devices Phase 1: Compatibility derivation (Compatible, Newer, Incompatible, Blocked)`
   - `FinMan Phase 7.4 - Delta Reconciliation Test Suite (R01-R40)`
   - `FinMan - Device Identity & Legacy Manifest Protection Suite`
   - `FinMan Phase 7.6 - New Device / Existing Repository Bootstrap Lifecycle Suite`
   - *Context*: Expectations drifted relative to Oct–Nov 2026 sync protocol & device manifest updates (`17d4f9f`, `4921df7`, `0f5ae34`, `1ac7647`).

> **Verification Warning**: Do **not** assume these `32` failures are harmless or resolved. Every failing suite represents unverified sync or recovery edge behavior until the underlying tests or runtime behavior are reconciled and re-executed with passing results.

---

## 4. Automated Node Suite vs. Android Physical-Device Validation

Passing `node --test` assertions verify pure JavaScript logic against `fake-indexeddb`, **not** native Android WebView or hardware integrations:

| Layer | Covered by `npm test` (Node + `fake-indexeddb`) | Requires Android Device / Emulator Validation |
|---|---|---|
| **Domain Math & Parsers** | Full execution of real ES modules (EMI, Fee Waiver, XIRR, Stock FIFO, CAS/CSV/XLS parsers, crypto) | Visual layout, keyboard numeric focus/scroll, WebView memory behavior |
| **Database Engine** | IndexedDB `STORE_DEFS` + `parseWhere` query engine in memory | Native `@capacitor-community/sqlite` `WAL` locking, `VACUUM INTO`, `PRAGMA integrity_check` |
| **Cloud Auth & Sync** | Mocked Drive HTTP clients & `GoogleAuthBridge` test doubles | Live Google Play Services `GoogleAuthBridgePlugin`, SHA-1 OAuth consent, silent token refresh |
| **Snapshot Recovery & Exports** | JS staging logic and schema validation | `NativeSnapshotRecoveryPlugin.java` streaming decrypt & `@capacitor/filesystem` `Directory.Documents` I/O |
| **OS Security & UX** | State helper unit checks | `@capgo/capacitor-native-biometric` prompt, hardware BackButton 5-tier stack, `StatusBarThemePlugin` |

---

## 5. Testing Expectations for Contributors & AI Agents

1. **Test Against `fake-indexeddb`**: Verify `db.js`, `transactions.js`, and `inventory.js` queries using `fake-indexeddb` so `parseWhere` behavior matches Web runtime.
2. **Assert Precision & Financial Invariants**: Verify 2-decimal monetary rounding, 6-decimal quantity precision, canonical SHA-256 parity (`canonicalEntity.js`), and double-entry balance reconciliation after restore/import paths.
3. **Never Claim Unverified Android/DRP Sign-Off**: Report exact scope, failures, and whether Android hardware or live IndexedDB/SQLite restore paths were actually exercised.
