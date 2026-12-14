# Otaku for Android

Otaku ships with two ways to run as an Android app:

## 1. Instant Install (Android PWA — No APK Required)

Otaku is a full Progressive Web App with a Workbox service worker, offline shell & poster caching, adaptive maskable icon, and Android launcher shortcuts (**Browse**, **Schedule**, **My List**, **History**).

1. Open your deployed Otaku URL in **Chrome for Android**.
2. Tap the **Install** button inside the app (navbar toolbar, profile menu, footer, or bottom banner), or open Chrome's menu (**⋮**) → **Install app**.
3. Otaku installs into your Android app drawer and launches full-screen without browser chrome.

## 2. Native Android APK (Capacitor)

A native Android project lives in [`android/`](../android/) (configured by [`capacitor.config.ts`](../capacitor.config.ts), package ID `app.otaku.anime`). It includes Android hardware back-button navigation, edge-to-edge dark theme (`#232A44`), native fullscreen landscape video playback, and a built-in **Ad, Popup & Redirect Firewall** (`AdBlocker.java` + `MainActivity.java`):

- **Direct-First Ad-Free Streaming**: Races MegaPlay & MegaVid direct HLS endpoints in parallel and plays inside Otaku's own `NativePlayer` (zero third-party embed scripts, with Skip Intro/Outro & next-episode prefetching).
- **Network-Layer Ad Blocker**: `shouldInterceptRequest` blocks 100+ ad, popunder, overlay, tracker, and anti-devtools domains with instant HTTP `204` responses — even inside cross-origin fallback iframes, without tripping `sandbox` detectors.
- **Redirect & Popup Kill Switch**: `shouldOverrideUrlLoading` locks top-level navigation to Otaku's local origin (blocking scam redirects and `intent://` hijacks), while `setSupportMultipleWindows(false)` + `onCreateWindow() -> false` physically prevent popups and popunders.

### Build locally

Prerequisites: Node 20+, JDK 21 (or 17), and Android Studio / Android SDK.

```bash
# 1. Build the Vite bundle and copy web assets into android/
npm run android:sync

# 2. Build a debug APK at android/app/build/outputs/apk/debug/app-debug.apk
npm run android:apk

# Or open the project in Android Studio to run on a device or sign a release AAB
npm run android:open
```

### Build automatically on GitHub Actions (No Android Studio needed)

Push this repository to GitHub and open **Actions → Build Android APK** (or click **Run workflow**). Download the `otaku-android-apk` artifact and install `app-debug.apk` on your Android phone.
