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
    allowMixedContent: true,
    backgroundColor: "#000000",
    captureInput: true,
    webContentsDebuggingEnabled: false,
  },
};

export default config;
