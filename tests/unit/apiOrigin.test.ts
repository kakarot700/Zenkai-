import assert from "node:assert/strict";
import test from "node:test";
import {
  apiUrl,
  DEFAULT_PRODUCTION_API_ORIGIN,
  isCrossOriginApi,
  isCrossOriginMediaRelay,
  mediaRelayApiUrl,
  resolveApiBase,
  resolveMediaRelayBase,
  resolveMediaRelayUrl,
} from "../../src/lib/apiOrigin";

test("web and SSR runtimes keep relative /api/* paths", () => {
  assert.equal(resolveApiBase(null), "");
  assert.equal(resolveApiBase(undefined), "");
  assert.equal(apiUrl("/api/source?mode=race", null), "/api/source?mode=race");
  assert.equal(isCrossOriginApi(null), false);

  const webWindow = {
    location: { origin: "https://zenkai.devs.surf", hostname: "zenkai.devs.surf", protocol: "https:" },
  };
  assert.equal(resolveApiBase(webWindow), "");
  assert.equal(apiUrl("/api/media?pl=1&u=https%3A%2F%2Fcdn.test%2Fa.m3u8", webWindow), "/api/media?pl=1&u=https%3A%2F%2Fcdn.test%2Fa.m3u8");
  assert.equal(isCrossOriginApi(webWindow), false);
});

test("Capacitor Android uses the canonical Zenkai production API origin", () => {
  assert.equal(DEFAULT_PRODUCTION_API_ORIGIN, "https://zenkai.devs.surf");
  const androidWindow = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    location: { origin: "https://localhost", hostname: "localhost", protocol: "https:" },
  };
  assert.equal(resolveApiBase(androidWindow), DEFAULT_PRODUCTION_API_ORIGIN);
  assert.equal(
    apiUrl("/api/source?mode=race&ep=1&lang=sub", androidWindow),
    `${DEFAULT_PRODUCTION_API_ORIGIN}/api/source?mode=race&ep=1&lang=sub`
  );
  assert.equal(
    apiUrl("/api/media?pl=1&u=https%3A%2F%2Fcdn.test%2Fa.m3u8", androidWindow),
    `${DEFAULT_PRODUCTION_API_ORIGIN}/api/media?pl=1&u=https%3A%2F%2Fcdn.test%2Fa.m3u8`
  );
  assert.equal(isCrossOriginApi(androidWindow), true);

  // Absolute external URLs are left untouched.
  assert.equal(apiUrl("https://cdn.test/seg.ts", androidWindow), "https://cdn.test/seg.ts");
});

test("Capacitor Android honors a custom HTTPS VITE_API_ORIGIN override and ignores invalid values", () => {
  const androidWindow = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    location: { origin: "https://localhost", hostname: "localhost", protocol: "https:" },
  };
  assert.equal(
    resolveApiBase(androidWindow, "https://custom.zenkai.example/subpath"),
    "https://custom.zenkai.example"
  );
  assert.equal(resolveApiBase(androidWindow, "http://insecure.example"), DEFAULT_PRODUCTION_API_ORIGIN);
  assert.equal(resolveApiBase(androidWindow, "not-a-url"), DEFAULT_PRODUCTION_API_ORIGIN);
});

test("Capacitor Android loading a remote server.url stays relative to that remote origin", () => {
  const remoteCapacitor = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    location: { origin: "https://preview.zenkai.app", hostname: "preview.zenkai.app", protocol: "https:" },
  };
  assert.equal(resolveApiBase(remoteCapacitor), "");
  assert.equal(apiUrl("/api/episode?probe=1", remoteCapacitor), "/api/episode?probe=1");
  assert.equal(isCrossOriginApi(remoteCapacitor), false);
});

test("VITE_MEDIA_RELAY_ORIGIN offloads /api/media and /api/episode independently of VITE_API_ORIGIN while preserving Android local proxy precedence", () => {
  const webWindow = {
    location: { origin: "https://zenkai.devs.surf", hostname: "zenkai.devs.surf", protocol: "https:" },
  };
  const cfOrigin = "https://relay.zenkai-edge.pages.dev/ignored-path";

  // Web with VITE_MEDIA_RELAY_ORIGIN routes /api/media and /api/episode to Cloudflare while apiUrl stays same-origin
  assert.equal(resolveMediaRelayBase(webWindow, cfOrigin), "https://relay.zenkai-edge.pages.dev");
  assert.equal(isCrossOriginMediaRelay(webWindow, cfOrigin), true);
  assert.equal(isCrossOriginMediaRelay(webWindow, "https://zenkai.devs.surf"), false);
  assert.equal(
    mediaRelayApiUrl("/api/episode?probe=1", webWindow, cfOrigin),
    "https://relay.zenkai-edge.pages.dev/api/episode?probe=1"
  );
  assert.equal(
    resolveMediaRelayUrl("https://cdn.test/master.m3u8", {
      playlist: true,
      win: webWindow,
      mediaRelayOrigin: cfOrigin,
    }),
    "https://relay.zenkai-edge.pages.dev/api/media?pl=1&u=https%3A%2F%2Fcdn.test%2Fmaster.m3u8"
  );
  // Invalid or non-HTTPS VITE_MEDIA_RELAY_ORIGIN falls back to relative web path
  assert.equal(
    resolveMediaRelayUrl("https://cdn.test/seg.ts", {
      playlist: false,
      win: webWindow,
      mediaRelayOrigin: "http://insecure.example",
    }),
    "/api/media?u=https%3A%2F%2Fcdn.test%2Fseg.ts"
  );
  assert.equal(
    resolveMediaRelayUrl("https://cdn.test/seg.ts", {
      playlist: false,
      win: webWindow,
      mediaRelayOrigin: "not-a-url",
    }),
    "/api/media?u=https%3A%2F%2Fcdn.test%2Fseg.ts"
  );

  // Capacitor Android WITHOUT local proxy honors VITE_MEDIA_RELAY_ORIGIN over VITE_API_ORIGIN
  const androidNoLocalProxy = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    location: { origin: "https://localhost", hostname: "localhost", protocol: "https:" },
  };
  assert.equal(
    resolveMediaRelayUrl("https://cdn.test/seg.ts", {
      playlist: false,
      win: androidNoLocalProxy,
      envOrigin: "https://api.zenkai.example",
      mediaRelayOrigin: cfOrigin,
    }),
    "https://relay.zenkai-edge.pages.dev/api/media?u=https%3A%2F%2Fcdn.test%2Fseg.ts"
  );

  // Capacitor Android WITH active 127.0.0.1 LocalMediaProxyServer ALWAYS takes precedence over VITE_MEDIA_RELAY_ORIGIN
  const androidWithLocalProxy = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    location: { origin: "https://localhost", hostname: "localhost", protocol: "https:" },
    __ZENKAI_LOCAL_PROXY__: {
      baseUrl: "http://127.0.0.1:41234",
      token: "abcdef0123456789abcdef0123456789",
    },
  };
  assert.equal(
    resolveMediaRelayUrl("https://cdn.test/master.m3u8", {
      playlist: true,
      win: androidWithLocalProxy,
      mediaRelayOrigin: cfOrigin,
    }),
    "http://127.0.0.1:41234/media?token=abcdef0123456789abcdef0123456789&pl=1&u=https%3A%2F%2Fcdn.test%2Fmaster.m3u8"
  );
});
