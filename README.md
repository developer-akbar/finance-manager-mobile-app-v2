# FinMan — Personal Finance, Portfolio & Pantry Manager

**FinMan** is an **offline-first, privacy-respecting personal finance manager** built with **React 18 + Vite 5 + Capacitor**, running natively on **Android** (SQLite WAL) and in **Desktop / Mobile Web Browsers** (IndexedDB `v17`).

Your data always lives locally on your device first—and optionally synchronizes across devices via **client-side AES-256-GCM encrypted deltas** stored exclusively inside your own **Google Drive `appDataFolder`**.

---

## ✨ What Makes FinMan Different

- **Real Double-Entry Semantics**: Keeps bank/wallet cash, credit card statement cycles (`Balance Payable` vs. unbilled `Outstanding`), transfers, investments, and loans cleanly separated so net worth and spending rates stay accurate.
- **Full Investment Portfolio & AMFI / NSE / BSE Pricing**: Dedicated brokerage & mutual fund ledgers, CAMS/KFintech CAS PDF import (`pdfjs-dist`), Zerodha/Groww tradebook import, FIFO cost-basis & XIRR calculations, and live NAV/LTP + historical CAGR charts (`api.mfapi.in` & Yahoo Finance).
- **Credit Card Optimizer & Fee Waiver Tracker**: Automated billing-cycle due alerts, annual fee-waiver progress tracking (`THRESHOLD_WAIVER`, `LIFETIME_FREE`, `FIXED_FEE`) with hard/soft exclusions, card perks recommender, and an EMI amortization calculator with 18% GST support.
- **Household Stock Inventory & Debt Tools**: Track consumable stock (`#stock`) with unit decomposition, FIFO multi-batch consumption rollovers (`#stock_ref_`), physical stock lending reconciliation, person-scoped Debt Tracker, Splitwise-style Trip Group Splits, and Warranty/Receipt Locker.
- **Offline-First + Zero-Knowledge Multi-Device Sync**: Instant local writes backed by an atomic 23-table SQLite/IndexedDB schema with `PBKDF2-HMAC-SHA256` + `AES-256-GCM` encrypted Google Drive delta sync and memory-safe Android native snapshot recovery.

---

## 🚀 Quickstart

### Run Locally in Browser

**Prerequisites**: `Node.js 18+`

```bash
# 1. Install dependencies
npm install

# 2. Start Vite dev server (http://localhost:5173)
npm run dev

# 3. Run unit & integration tests (Node built-in runner + fake-indexeddb)
npm test

# 4. Production build (outputs to dist/)
npm run build
```

### Build & Run on Android (Capacitor)

**Prerequisites**: `Node.js 18+`, **JDK 17**, **Android Studio** with **Android SDK API 36** (`minSdkVersion = 24`, `targetSdkVersion = 36`).

```bash
# 1. Build web assets and sync into android/
npm run build
npx cap sync android
# (Or shorthand: npm run android)

# 2. Ensure custom launcher icons are copied
npm run copy-icons

# 3. Open in Android Studio and Run / Build Signed APK
npx cap open android
```

> See [DEVELOPMENT.md](./docs/DEVELOPMENT.md) and [RELEASE-AND-DEPLOYMENT.md](./docs/RELEASE-AND-DEPLOYMENT.md) for environment variables (`VITE_GOOGLE_CLIENT_ID`), Vercel proxy setup (`vercel.json`), and Android native plugin details.

---

## 🏗 Tech Stack Summary

| Layer | Technology |
|---|---|
| **UI & Charts** | React 18, CSS Custom Properties (Light/Dark + 6 Header Themes), Recharts (`2.12.7`) |
| **Build & Hosting** | Vite 5, Vercel (`vercel.json` SPA fallback + `/api/yahoo` proxies) |
| **Android Runtime** | Capacitor (`@capacitor/core ^5.7.8`, `@capacitor/cli ^8.2.0`), Java 17, Native Plugins (`GoogleAuthBridge`, `NativeSnapshotRecovery`, `StatusBarTheme`) |
| **Local Storage** | Android SQLite (`@capacitor-community/sqlite`, `WAL` mode) & Browser IndexedDB (`finman_v2`, `v17`, 23 stores) |
| **Security & Sync** | Web Crypto / Java JCA (`PBKDF2-HMAC-SHA256` 100k iter + `AES-256-GCM`), Google Drive `drive.appdata`, `@capgo/capacitor-native-biometric` |
| **Document & Data Parsers** | `pdfjs-dist` (CAS PDFs), `xlsx` SheetJS (XLS/XLSX reports), RFC 4180 CSV parser, Indian Bank/UPI SMS parser |

---

## 📚 Documentation Hub

| Document | Audience & Purpose |
|---|---|
| **[PRODUCT-OVERVIEW.md](./docs/PRODUCT-OVERVIEW.md)** | Problem statement, product vision, target workflows, platform support, and maturity boundaries |
| **[FEATURES.md](./docs/FEATURES.md)** | Complete module-by-module feature inventory across all 9 views and utilities |
| **[ARCHITECTURE.md](./docs/ARCHITECTURE.md)** | Frontend/state/routing architecture, SQLite ↔ IndexedDB parity, native Android plugins, and Mermaid diagrams |
| **[DATABASE.md](./docs/DATABASE.md)** | All 23 database stores (`v17`), columns, indexes, atomic mutations, migrations, and default seed data |
| **[BUSINESS-RULES.md](./docs/BUSINESS-RULES.md)** | Exact accounting formulas: CC cycles, Fee Waivers, EMI math, XIRR/FIFO lots, Stock rollovers, canonical checksums |
| **[SYNC-AND-STORAGE.md](./docs/SYNC-AND-STORAGE.md)** | Google Drive Cloud Sync v3 Delta Engine, encryption, device manifests, 3-way conflicts, offline limits |
| **[BACKUP-AND-RECOVERY.md](./docs/BACKUP-AND-RECOVERY.md)** | Independent encrypted `.finman`/JSON/CSV backups, `VACUUM INTO`, Android memory-safe snapshot recovery, clipboard sync |
| **[DEVELOPMENT.md](./docs/DEVELOPMENT.md)** | Toolchain, directory layout, env config, local dev, boot lifecycle, and known repository notes |
| **[TESTING.md](./docs/TESTING.md)** | Running `node --test`, coverage across 109 test files, current test status & known drift |
| **[RELEASE-AND-DEPLOYMENT.md](./docs/RELEASE-AND-DEPLOYMENT.md)** | Web (Vercel) and Android APK/AAB release checklists and version metadata locations |
| **[Stock Inventory Guide](./docs/stock_inventory_guide.md)** | End-user & workflow guide for pantry stock batches, FIFO consumption, and activity history |
| **[CHANGELOG.md](./CHANGELOG.md)** | Consolidated release history linking [`change-logs/`](./change-logs/README.md) (`v2.2.1.0`–`v2.2.1.4` + `UNRELEASED.md`) |

---

## ⚠️ Important Privacy, Backup & Version Notes

- **No Secrets in Git**: Never commit `.env*`, keystores, OAuth credentials, `*.db*` files, or `.finman` archives.
- **Sync vs. Backup**: Google Drive Cloud Sync replicates edits across devices, while manual backup/restore still has documented store exclusions and non-atomic Web IndexedDB restore caveats—see [BACKUP-AND-RECOVERY.md](./docs/BACKUP-AND-RECOVERY.md) and [DATABASE.md](./docs/DATABASE.md) for current gaps and BCP/DRP status.
- **Version Metadata Mismatch**: Version strings currently diverge across files ([`package.json`](./package.json) `2.2.1.1`, [`Settings.jsx`](./src/components/Settings/Settings.jsx) `v2.2.1.3`, [`Layout.jsx`](./src/components/Layout/Layout.jsx) `v2.2`, and `backupEngine.js` `2.3.0`), with zero Git tags. Post-`v2.2.1.4` work is grouped cleanly under [`UNRELEASED.md`](./change-logs/UNRELEASED.md) without inventing release versions.
