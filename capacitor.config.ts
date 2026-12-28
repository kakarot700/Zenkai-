import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "app.otaku.anime",
  appName: "Zenkai",
  webDir: "dist",
  backgroundColor: "#000000",
  server: {
    androidScheme: "https",
    cleartext: true,
  },
  android: {
    allowMixedContent: false,
    backgroundColor: "#000000",
    // Keep Chromium WebView's native InputConnection for full Android IME
    // compatibility (autocorrect, swipe typing, CJK composition, autofill).
    // Android TV D-Pad navigation uses dispatchKeyEvent and is unaffected.
    captureInput: false,
    minWebViewVersion: 64,
    webContentsDebuggingEnabled: false,
  },
};

export default config;
