import path from "path";
import { fileURLToPath } from "url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { viteSingleFile } from "vite-plugin-singlefile";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * `SINGLE_FILE=1` keeps the old one-HTML-file build, for a host that can only
 * serve a single document. It is deliberately **not** the default any more:
 *
 *  · single-file mode turns every asset into a `data:` URI, so the five posters
 *    in `src/assets` became 1.58 MB of base64 inside the document; and
 *  · it disables code splitting, so `hls.js` and `mux.js` — both imported
 *    lazily, both documented as "loaded on demand" — were inlined into the
 *    initial payload anyway.
 *
 * Measured: 3.19 MB of HTML (1.70 MB gzipped) before first paint. The normal
 * build ships the same code as a small entry chunk plus fetchable images and
 * separate, actually-lazy chunks, which is the difference the download sheet
 * spends pages of prose trying to give a slow phone.
 */
const singleFile = process.env.SINGLE_FILE === "1";

const pwaPlugin = VitePWA({
  registerType: "autoUpdate",
  includeAssets: [
    "apple-touch-icon.png",
    "icon-192.png",
    "icon-512.png",
    "icon-maskable-512.png",
    "og.png",
  ],
  manifest: {
    id: "/",
    name: "Zenkai — Stream Anime",
    short_name: "Zenkai",
    description: "Stream anime with sub & dub, ad-free custom player, turbo MP4 downloads, simulcast schedule, and tracking.",
    theme_color: "#000000",
    background_color: "#000000",
    display: "standalone",
    display_override: ["standalone", "minimal-ui"],
    orientation: "any",
    start_url: "/",
    scope: "/",
    categories: ["entertainment", "video"],
    icons: [
      {
        src: "/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
    shortcuts: [
      {
        name: "Browse Anime",
        short_name: "Browse",
        description: "Search and filter the anime catalog",
        url: "/#/browse",
        icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }],
      },
      {
        name: "Airing Schedule",
        short_name: "Schedule",
        description: "Check today's simulcast releases",
        url: "/#/schedule",
        icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }],
      },
      {
        name: "My List",
        short_name: "My List",
        description: "Open your saved anime watchlist",
        url: "/#/mylist",
        icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }],
      },
      {
        name: "Watch History",
        short_name: "History",
        description: "Resume recently watched episodes",
        url: "/#/history",
        icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }],
      },
    ],
  },
  workbox: {
    maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
    globPatterns: ["**/*.{js,css,html,ico,png,svg,woff,woff2,vtt}"],
    navigateFallback: "index.html",
    navigateFallbackDenylist: [/^\/api\//],
    runtimeCaching: [
      {
        urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
        handler: "CacheFirst",
        options: {
          cacheName: "google-fonts-cache",
          expiration: {
            maxEntries: 10,
            maxAgeSeconds: 60 * 60 * 24 * 365,
          },
          cacheableResponse: {
            statuses: [0, 200],
          },
        },
      },
      {
        urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
        handler: "CacheFirst",
        options: {
          cacheName: "gstatic-fonts-cache",
          expiration: {
            maxEntries: 10,
            maxAgeSeconds: 60 * 60 * 24 * 365,
          },
          cacheableResponse: {
            statuses: [0, 200],
          },
        },
      },
      {
        urlPattern: /^https:\/\/(s4\.anilist\.co|wp\.youtube-anime\.com)\/.*/i,
        handler: "StaleWhileRevalidate",
        options: {
          cacheName: "anime-posters-cache",
          expiration: {
            maxEntries: 160,
            maxAgeSeconds: 60 * 60 * 24 * 7,
          },
          cacheableResponse: {
            statuses: [0, 200],
          },
        },
      },
    ],
  },
  devOptions: {
    enabled: false,
    type: "module",
  },
});

const LOCAL_API_ROUTES: Record<string, string> = {
  "/api/source": "/api/source.ts",
  "/api/media": "/api/media.ts",
  "/api/health": "/api/health.ts",
  "/api/episode": "/api/episode.ts",
  "/api/themes": "/api/themes.ts",
  "/api/theme-download": "/api/theme-download.ts",
  "/api/android-release": "/api/android-release.ts",
};

const localApiDevPlugin = () => ({
  name: "otaku-local-api-dev",
  configureServer(server: import("vite").ViteDevServer) {
    type ApiHandler = (
      r: import("node:http").IncomingMessage,
      s: import("node:http").ServerResponse
    ) => Promise<void>;
    const inflight = new Map<string, Promise<ApiHandler>>();
    const loadHandler = (entry: string): Promise<ApiHandler> => {
      const existing = inflight.get(entry);
      if (existing) return existing;
      const promise = server
        .ssrLoadModule(entry)
        .then((mod) => mod.default as ApiHandler)
        .finally(() => inflight.delete(entry));
      inflight.set(entry, promise);
      return promise;
    };

    server.httpServer?.once("listening", () => {
      void loadHandler("/api/source.ts").catch(() => undefined);
      void loadHandler("/api/media.ts").catch(() => undefined);
    });

    server.middlewares.use((req, res, next) => {
      const pathname = (req.url ?? "/").split("?")[0];
      const entry = LOCAL_API_ROUTES[pathname];
      if (!entry) {
        next();
        return;
      }
      loadHandler(entry)
        .then((handler) => handler(req, res))
        .catch((err) => next(err));
    });
  },
});

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    localApiDevPlugin(),
    react(),
    tailwindcss(),
    ...(singleFile ? [viteSingleFile()] : [pwaPlugin]),
  ],
  worker: {
    format: "es",
  },
  build: {
    // Images as files, not base64 blobs inside JS or HTML.
    assetsInlineLimit: 2048,
    // A phone with a slow link benefits from parallel bytes.
    modulePreload: { polyfill: true },
    chunkSizeWarningLimit: 750,
    minify: "terser",
    terserOptions: {
      compress: { passes: 2, drop_debugger: true },
      format: { comments: false },
    },
  },
  optimizeDeps: {
    include: ["hls.js"],
  },
  server: {
    host: "0.0.0.0",
    allowedHosts: true,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});
