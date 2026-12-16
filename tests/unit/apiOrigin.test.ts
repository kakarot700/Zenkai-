import assert from "node:assert/strict";
import test from "node:test";
import {
  apiUrl,
  DEFAULT_PRODUCTION_API_ORIGIN,
  isCrossOriginApi,
  resolveApiBase,
} from "../../src/lib/apiOrigin";

test("web and SSR runtimes keep relative /api/* paths", () => {
  assert.equal(resolveApiBase(null), "");
  assert.equal(resolveApiBase(undefined), "");
  assert.equal(apiUrl("/api/source?mode=race", null), "/api/source?mode=race");
  assert.equal(isCrossOriginApi(null), false);

  const webWindow = {
    location: { origin: "https://zenkai-roan.vercel.app", hostname: "zenkai-roan.vercel.app", protocol: "https:" },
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
