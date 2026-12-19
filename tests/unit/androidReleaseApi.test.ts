import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import vercelRelease from "../../api/android-release";
import { onRequest as cloudflareRelease } from "../../functions/api/android-release";
import { parseReleaseManifest } from "../../src/lib/androidUpdater";

test("release feeds give the installed Android updater a trusted, direct URL for the advertised APK", async (t) => {
  const manifest = JSON.parse(readFileSync("public/android-release.json", "utf8"));
  const expected = `https://zenkai-roan.vercel.app/downloads/${manifest.apkFileName}`;
  const nativePlugin = readFileSync(
    "android/app/src/main/java/app/otaku/anime/ZenkaiUpdaterPlugin.java",
    "utf8"
  );
  const allowlist = nativePlugin.match(/ALLOWED_UPDATE_HOSTS = new HashSet<>\(Arrays\.asList\(([\s\S]*?)\)\);/)?.[1];
  assert.ok(allowlist?.includes('"zenkai-roan.vercel.app"'));
  assert.equal(manifest.apkUrl, expected);

  const server = createServer((req, res) => void vercelRelease(req, res));
  t.after(() => server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const localOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === localOrigin) return realFetch(input, init);
    assert.equal(url.pathname, "/android-release.json");
    // Even if an older cached manifest has the incompatible address, the
    // server must construct the native URL from the versioned file name.
    return Response.json({ ...manifest, apkUrl: "https://zenkai.devs.surf/api/android-release?download=1" });
  });

  const responses = await Promise.all([
    fetch(`${localOrigin}/api/android-release`),
    cloudflareRelease({ request: new Request("https://mirror.example/api/android-release") }),
  ]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.apkUrl, expected);
    assert.equal(body.downloadUrl, "/api/android-release?download=1");
    const release = parseReleaseManifest(body);
    assert.equal(release.apkUrl, expected);
    assert.equal(release.versionCode, manifest.versionCode);
  }
});
