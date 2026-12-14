import test from "node:test";
import assert from "node:assert/strict";
import { edgeCorsFor, edgeTargetUrl, isPrivateIpLiteral } from "../../functions/api/_shared";
import { onRequest as healthHandler } from "../../functions/api/health";
import { onRequest as mediaHandler } from "../../functions/api/media";

test("Cloudflare Edge SSRF guards block private IPs, metadata endpoints, HTTP, and rebinding hosts", () => {
  assert.equal(isPrivateIpLiteral("127.0.0.1"), true);
  assert.equal(isPrivateIpLiteral("169.254.169.254"), true);
  assert.equal(isPrivateIpLiteral("10.0.0.5"), true);
  assert.equal(isPrivateIpLiteral("192.168.1.1"), true);
  assert.equal(isPrivateIpLiteral("::1"), true);
  assert.equal(isPrivateIpLiteral("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateIpLiteral("1.1.1.1"), false);

  assert.equal(edgeTargetUrl("https://cdn.example.com/seg1.ts")?.hostname, "cdn.example.com");
  assert.equal(edgeTargetUrl("http://cdn.example.com/seg1.ts"), null);
  assert.equal(edgeTargetUrl("https://localhost/secret"), null);
  assert.equal(edgeTargetUrl("https://metadata.google.internal/computeMetadata"), null);
  assert.equal(edgeTargetUrl("https://127.0.0.1.nip.io/ssrf"), null);
  assert.equal(edgeTargetUrl("https://169.254.169.254/latest/meta-data/"), null);
});

test("Cloudflare Edge CORS permits same-origin or allowlisted origins and rejects others", () => {
  const sameOrigin = new Request("https://otaku.pages.dev/api/health", {
    headers: { origin: "https://otaku.pages.dev" },
  });
  assert.equal(edgeCorsFor(sameOrigin), "https://otaku.pages.dev");

  const crossOrigin = new Request("https://otaku.pages.dev/api/health", {
    headers: { origin: "https://evil.example" },
  });
  assert.equal(edgeCorsFor(crossOrigin), "null");
  assert.equal(
    edgeCorsFor(crossOrigin, { ALLOWED_RELAY_ORIGINS: "https://evil.example" }),
    "https://evil.example"
  );

  const capacitorOrigin = new Request("https://otaku.pages.dev/api/media", {
    headers: { origin: "https://localhost" },
  });
  assert.equal(edgeCorsFor(capacitorOrigin), "https://localhost");

  const iosCapacitorOrigin = new Request("https://otaku.pages.dev/api/media", {
    headers: { origin: "capacitor://localhost" },
  });
  assert.equal(edgeCorsFor(iosCapacitorOrigin), "capacitor://localhost");
});

test("Cloudflare Pages /functions/api/media responds 204 to Capacitor OPTIONS preflight", async () => {
  const res = await mediaHandler({
    request: new Request("https://otaku.pages.dev/api/media", {
      method: "OPTIONS",
      headers: { origin: "https://localhost" },
    }),
    env: {},
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://localhost");
  assert.match(res.headers.get("access-control-allow-headers") ?? "", /Range/i);
});

test("Cloudflare Pages /functions/api/health returns edge metadata JSON", async () => {
  const res = await healthHandler({
    request: new Request("https://otaku.pages.dev/api/health"),
    env: {},
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; runtime: string; streaming: boolean };
  assert.equal(body.ok, true);
  assert.equal(body.runtime, "cloudflare-pages");
  assert.equal(body.streaming, true);
});

test("Cloudflare Pages /functions/api/media blocks private URLs with 400", async () => {
  const res = await mediaHandler({
    request: new Request("https://otaku.pages.dev/api/media?u=https://127.0.0.1/secret.ts"),
    env: {},
  });
  assert.equal(res.status, 400);
});
