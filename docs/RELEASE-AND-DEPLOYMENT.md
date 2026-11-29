# FinMan — Release & Deployment Guide

FinMan deploys to two targets from the same `src/` codebase: **Web (Vercel / static hosting)** and **Android Native APK/AAB (Gradle + Capacitor)**.

---

## 1. Web Build & Vercel Deployment

### Build Configuration (`vite.config.js`)
- `base: './'` (relative asset paths supporting both root web hosting and Capacitor WebView)
- `outDir: 'dist'`
- `sourcemap: false`

### Vercel Configuration (`vercel.json`)
- **Build Command**: `npm run build`
- **Output Directory**: `dist`
- **CORS Proxy Rewrites** (required so browser clients can query Yahoo Finance equity/ETF charts without CORS errors):
  - `/api/yahoo/:path*` -> `https://query1.finance.yahoo.com/:path*`
  - `/api/yahoo2/:path*` -> `https://query2.finance.yahoo.com/:path*`
- **SPA Fallback**: All other paths rewrite cleanly to `/index.html`.

### Deployment Checklist (Web)
1. Configure `VITE_GOOGLE_CLIENT_ID` in the hosting environment (e.g., Vercel Environment Variables) if pre-wiring Web Google OAuth; otherwise users can supply/configure Client ID in Settings.
2. Add your production origin (e.g., `https://your-app.vercel.app`) to **Authorized JavaScript Origins** in Google Cloud Console for GIS OAuth.
3. Run `npm run build` and deploy `dist/`.

---

## 2. Android Native Build & Release

### Current Android Project Configuration
- **App ID**: `com.akbar.finman` (`capacitor.config.json`, `android/app/build.gradle`)
- **App Name**: `FinMan`
- **Capacitor Runtime Settings (`capacitor.config.json`)**:
  - `webDir: "dist"`
  - `androidIsEncryption: false`
  - `webContentsDebuggingEnabled: false`
- **Gradle SDK & Java (`android/variables.gradle` & `android/app/build.gradle`)**:
  - `minSdkVersion = 24`
  - `compileSdkVersion = 36`
  - `targetSdkVersion = 36`
  - Java `17`
  - `largeHeap="true"` and `allowBackup="true"` (`AndroidManifest.xml`)
- **Google Play Services Auth**: `com.google.android.gms:play-services-auth:21.2.0` (requires release SHA-1 certificate fingerprint registered in Google Cloud Console for the Android OAuth client bound to package `com.akbar.finman`!).

### Step-by-Step Android Release Build

```bash
# 1. Verify tests and clean production web build
npm test
npm run build

# 2. Sync dist/ and plugins to Android project
npx cap sync android

# 3. Ensure latest launcher icons are copied into android/app/src/main/res/mipmap-*
npm run copy-icons
```

4. Open `android/` in **Android Studio** (`npx cap open android`).
5. Confirm **JDK 17** under Gradle Settings.
6. Run **Build → Clean Project → Rebuild Project** if icons or native plugins changed.
7. Generate signed APK or Android App Bundle (`.aab`) via **Build → Generate Signed Bundle / APK...** using your private keystore (**never** commit keystores or signing passwords to Git).

---

## 3. Version Synchronization Checklist (Current Drift Note)

When cutting a formal tagged release, update **all** of these locations together so UI, package metadata, and changelogs match:

| Location | Current Value Observed | Purpose |
|---|---|---|
| [`package.json`](../package.json) (`version`) | `"2.2.1.1"` | Node package & `npm` scripts metadata |
| [`src/components/Settings/Settings.jsx`](../src/components/Settings/Settings.jsx) (About card) | `v2.2.1.3` | Displayed under **Settings → About** |
| [`src/components/Layout/Layout.jsx`](../src/components/Layout/Layout.jsx) (`brand-version`) | `v2.2` | Displayed in Desktop Sidebar header |
| `src/services/backupEngine.js` (`CURRENT_APP_VERSION`, active BCP/DRP) | `'2.3.0'` | Embedded in v3.0.0 backup metadata |
| [`android/app/build.gradle`](../android/app/build.gradle) (`versionCode` / `versionName`) | Managed inside `android/app/build.gradle` | Play Store / APK version metadata |
| [`CHANGELOG.md`](../CHANGELOG.md) & [`change-logs/`](../change-logs/) | `v2.2.1.0`–`v2.2.1.4` + `UNRELEASED.md` | Release notes history (post-`v2.2.1.4` changes intentionally un-versioned under `UNRELEASED.md`) |
| Git Tag | *(none currently tagged)* | Annotated Git release marker (`git tag vX.Y.Z`) |
