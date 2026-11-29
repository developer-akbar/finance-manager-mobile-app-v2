# FinMan — Development & Rebuild Guide

This guide provides everything required for a developer or AI coding agent to set up, build, modify, test, or reconstruct FinMan from scratch without undisclosed local knowledge.

---

## 1. Prerequisites & Verified Toolchain Versions

| Tool | Required / Configured Version | Verification Command |
|---|---|---|
| **Node.js** | `v18+` (tested cleanly on Node with native `node --test` runner) | `node -v` |
| **npm** | Bundled with Node | `npm -v` |
| **JDK (Android builds)** | **Java 17** (`sourceCompatibility = VERSION_17` in `android/app/build.gradle`) | `java -version` |
| **Android SDK** | `minSdkVersion = 24`, `compileSdkVersion = 36`, `targetSdkVersion = 36` (`android/variables.gradle`) | Android Studio SDK Manager |
| **Android Studio** | Any modern release supporting Gradle / SDK 36 (`cordovaAndroidVersion = '14.0.1'`) | — |

---

## 2. Core Dependencies (`package.json`)

| Package | Declared Version | Role |
|---|---|---|
| `react`, `react-dom` | `^18.3.1` | UI rendering (React 18 StrictMode) |
| `vite`, `@vitejs/plugin-react` | `^5.3.4`, `^4.3.1` | Frontend dev server & production bundler |
| `@capacitor/core`, `@capacitor/app`, `@capacitor/filesystem` | `^5.7.8`, `^5.0.8`, `^5.2.2` | Hybrid native bridge, hardware back handler, native file export |
| `@capacitor/cli`, `@capacitor/android` | `^8.2.0` (`cli`), `^5.7.8` (`android`) | Capacitor CLI sync & Android WebView runtime (*note version mismatch: CLI v8 with Core/Android v5*) |
| `@capacitor-community/sqlite` | `^5.7.4` | Native SQLite WAL database on Android |
| `@capgo/capacitor-native-biometric` | `^5.1.1` | Android Fingerprint / Face ID unlock |
| `recharts` | `^2.12.7` | Dashboard, Accounts, Analytics, and Historical Investment charts |
| `pdfjs-dist` | `^3.11.174` | Offline CAMS / KFintech CAS PDF text extraction (`extractTextFromPDF`) |
| `xlsx` | `^0.18.5` | Money Manager XLS parsing & custom Excel report generation (`index.html` also loads CDNJS `xlsx.full.min.js`) |
| `uuid` | `^9.0.1` | Entity UUID generation |
| `fake-indexeddb` (devDependency) | `^6.2.5` | In-memory IndexedDB polyfill for `node --test` |

---

## 3. Environment Variables & Configuration

FinMan uses minimal build-time configuration and **zero hardcoded server secrets**:

| Variable | Where Used | Purpose |
|---|---|---|
| `VITE_GOOGLE_CLIENT_ID` | [`src/services/googleAuth.js`](../src/services/googleAuth.js) | Google OAuth 2.0 Web/PKCE Client ID for browser Google Drive Sync (`appDataFolder` scope). Can be supplied via `.env.local` (git-ignored) or entered dynamically in the Cloud Sync UI (`localStorage` override). |

- **No `.env` file is committed**. Never commit API keys, OAuth client secrets, keystores, `.finman` encrypted backups, or `*.db` files (all ignored in `.gitignore`).
- On Android, native Google Sign-In uses Play Services (`com.google.android.gms:play-services-auth:21.2.0`) configured for `com.akbar.finman` without reading `VITE_GOOGLE_CLIENT_ID`.

---

## 4. Local Setup & Development Commands

```bash
# 1. Clone and install dependencies
git clone <repository-url> finman-v2
cd finman-v2
npm install

# 2. Start Vite web development server (http://localhost:5173)
npm run dev

# 3. Run unit and integration test suites (Node built-in runner)
npm test

# 4. Create optimized production bundle in dist/
npm run build

# 5. Preview production bundle locally
npm run preview
```

### Vite Dev Proxy (`vite.config.js`)
During local web development (`npm run dev`), Vite proxies market data requests automatically to bypass browser CORS restrictions:
- `/api/yahoo/*` -> `https://query1.finance.yahoo.com/*`
- `/api/yahoo2/*` -> `https://query2.finance.yahoo.com/*`

Mutual fund quotes call `https://api.mfapi.in/mf/{schemeCode}` directly (CORS-enabled).

---

## 5. Android Build & Sync Workflow

Unlike minimal Capacitor templates, the `android/` directory is present in the workspace and tracks three custom native Java source files explicitly in `.gitignore` exceptions (`MainActivity.java`, `GoogleAuthBridgePlugin.java`, `NativeSnapshotRecoveryPlugin.java`).

```bash
# 1. Build production web assets into dist/
npm run build

# 2. Sync dist/ and Capacitor plugins into android/
npx cap sync android
# (Or run combined npm script: npm run android)

# 3. Copy app icons into android mipmap-* folders (if icons updated)
npm run copy-icons
# (Executes: bash copy-icons.sh)

# 4. Open Android Studio to compile APK / AAB or deploy via ADB
npx cap open android
```

### Custom Android Native Plugin Checklist
When reconstructing Android from scratch (`npx cap add android`), ensure [`MainActivity.java`](../android/app/src/main/java/com/akbar/finman/MainActivity.java) registers all plugins **before** `super.onCreate(savedInstanceState)`:
1. `CapacitorSQLite.class`
2. `GoogleAuthBridgePlugin.class`
3. `NativeSnapshotRecoveryPlugin.class`
4. `StatusBarThemePlugin.class`

And ensure [`AndroidManifest.xml`](../android/app/src/main/AndroidManifest.xml) includes permissions `INTERNET` and `USE_BIOMETRIC`, `android:largeHeap="true"` (critical for large JSON/SQLite operations), and `FileProvider` for export sharing.

---

## 6. Database Initialization & Boot Sequence

On startup (`AppContext.jsx` -> `db.js`):
1. `getDB()` selects `CapacitorSQLite` on Android (`Capacitor.isNativePlatform()`) or opens IndexedDB `finman_v2` (version `17`) on Web.
2. `applySchema(db)` ensures all 23 tables and indexes exist and runs `ensureSyncSchema(db)` + `pruneAcknowledgedDeltas(db)`.
3. If DB is empty **and** `!shouldSuppressLocalSeeding()`, `defaults.js` seeds the 5 account groups, 12 accounts, and 16 categories.
4. Legacy idempotent migrations run once per flag (`sub_accounts_migrated_v2`, `historical_charges_reconciled`, `migrateExistingBrokerages`).
5. `processDueRepeat()` instantiates overdue recurring repeat transactions.
6. `initDeltaSyncRuntime()` hydrates local sync identity and schedules background sync if Google Drive + Sync PIN are unlocked.

---

## 7. Known Repository Quirks & Developer Notes

Developers/agents inspecting the repo should be aware of these verified non-blocking quirks:
1. **Stale Version Strings Across Files**: `package.json` declares `"version": "2.2.1.1"`, `Settings.jsx` About card prints `v2.2.1.3`, and `Layout.jsx` sidebar badge prints `v2.2`. There are zero Git tags (`git tag -l` returns empty).
2. **Legacy Artifact Files Under `src/`**: Unreferenced backup/scratch files exist in git history/tree (`src/services/deltaSyncCoordinator.js.bak`, `src/services/deviceManifest.js.bak`, `src/utils/xirr_regression.cjs`).
3. **PinLock Copy vs. Code**: `Settings.jsx` still stores/describes an idle lock string (`pinIdleSeconds: 10`), whereas `PinLock.jsx` actually enforces background-only locking (`>= 5000 ms` hidden).
4. **Stock Inventory Legacy Guide**: [`docs/stock_inventory_guide.md`](./stock_inventory_guide.md) (Sept 2026) documents UI basics; see [`BUSINESS-RULES.md`](./BUSINESS-RULES.md) for later Oct–Nov 2026 additions (Stock Activity History Drawer, cross-product ref guard, and `stockLendingDebt.js` reconciliation).
5. **Group Splits Local Persistence**: `GroupSplitManager.jsx` saves groups directly in `localStorage` (`finman_shared_groups`) with sample defaults, bypassing `db.js` and Cloud Sync.
