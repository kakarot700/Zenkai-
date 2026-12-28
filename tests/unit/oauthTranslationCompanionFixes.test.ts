import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import oauthHandler from "../../api/oauth";
import translateHandler from "../../api/translate";
import CompanionRemoteDrawer from "../../src/components/CompanionRemoteDrawer";
import useAuthStore from "../../src/hooks/useAuthStore";
import {
  getRemoteChannelStatus,
  publishRemoteChannelStatus,
  publishRemoteDevices,
  resolveCompanionRemoteReadiness,
} from "../../src/lib/deviceHandoff";
import {
  clearSubtitleTranslationMemoryCache,
  resolveSubtitleTranslationFeedback,
  translateSubtitlesWithCache,
} from "../../src/lib/subtitleTranslate";
import {
  clearTranslateFrameCache,
  getSignLensStatusSummary,
  translateVideoFrame,
} from "../../src/lib/translateFrameLens";
import { resolveRequestOrigin } from "../../src/server/oauthConfig";
import { translateSubtitleCues } from "../../src/server/subtitleTranslate";
import {
  clearMemoryCachedFrames,
  sanitizeImageDataUrl,
  translateFrameWithVision,
} from "../../src/server/translateFrame";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  writableEnded: boolean;
  setHeader(name: string, value: string | number | readonly string[]): void;
  getHeader(name: string): string | undefined;
  writeHead(status: number, headers?: Record<string, string>): void;
  end(chunk?: string | Buffer): void;
}

function makeReq(
  url: string,
  method = "GET",
  body?: string,
  headers: Record<string, string | string[] | undefined> = {}
) {
  const emitter = new EventEmitter() as EventEmitter & {
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    socket: { remoteAddress: string };
    complete: boolean;
    [Symbol.asyncIterator]: () => AsyncGenerator<Buffer>;
  };
  emitter.method = method;
  emitter.url = url;
  emitter.headers = headers;
  emitter.socket = { remoteAddress: "203.0.113.10" };
  emitter.complete = true;

  if (body !== undefined) {
    const buf = Buffer.from(body, "utf8");
    queueMicrotask(() => {
      emitter.emit("data", buf);
      emitter.emit("end");
    });
    emitter[Symbol.asyncIterator] = async function* () {
      yield buf;
    };
  } else {
    queueMicrotask(() => {
      emitter.emit("end");
    });
    emitter[Symbol.asyncIterator] = async function* () {
      // empty body
    };
  }

  return emitter;
}

function makeRes(): MockResponse {
  const headers: Record<string, string> = {};
  const res: MockResponse = {
    statusCode: 200,
    headers,
    body: "",
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    writeHead(status: number, extra?: Record<string, string>) {
      res.statusCode = status;
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          headers[k.toLowerCase()] = v;
        }
      }
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        res.body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      }
      res.writableEnded = true;
    },
  };
  return res;
}

// ── 1. OAuth host / origin derivation ────────────────────────

test("resolveRequestOrigin derives origin from proxy headers, host, and falls back to https://localhost", () => {
  assert.equal(
    resolveRequestOrigin({
      "x-forwarded-proto": "https, http",
      "x-forwarded-host": "zenkai.devs.surf, proxy.internal",
      host: "127.0.0.1:3000",
    }),
    "https://zenkai.devs.surf"
  );

  assert.equal(
    resolveRequestOrigin({
      "x-forwarded-proto": "http",
      host: "localhost:5173",
    }),
    "http://localhost:5173"
  );

  // Invalid protocol defaults to https
  assert.equal(
    resolveRequestOrigin({
      "x-forwarded-proto": "javascript",
      "x-forwarded-host": "app.example.com",
    }),
    "https://app.example.com"
  );

  // Missing or invalid host falls back to https://localhost
  assert.equal(resolveRequestOrigin({}), "https://localhost");
  assert.equal(resolveRequestOrigin(undefined), "https://localhost");
  assert.equal(
    resolveRequestOrigin({
      "x-forwarded-proto": "https",
      "x-forwarded-host": "evil.com/injected",
    }),
    "https://localhost"
  );
});

test("api/oauth derives callback redirect_uri from x-forwarded-proto and x-forwarded-host when unset", async () => {
  const prevClientId = process.env.ANILIST_CLIENT_ID;
  const prevClientSecret = process.env.ANILIST_CLIENT_SECRET;
  const prevRedirect = process.env.ANILIST_REDIRECT_URI;
  const prevFetch = globalThis.fetch;

  let capturedRedirectUri = "";
  process.env.ANILIST_CLIENT_ID = "client-123";
  process.env.ANILIST_CLIENT_SECRET = "secret-456";
  delete process.env.ANILIST_REDIRECT_URI;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { redirect_uri?: string };
    capturedRedirectUri = parsed.redirect_uri ?? "";
    return new Response(
      JSON.stringify({ access_token: "tok-abc", token_type: "Bearer", expires_in: 3600 }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const res = makeRes();
    await oauthHandler(
      makeReq("/api/oauth?provider=anilist&code=auth-code-1", "GET", undefined, {
        "x-forwarded-proto": "https, http",
        "x-forwarded-host": "zenkai.devs.surf, edge.internal",
      }) as any,
      res as any
    );
    assert.equal(res.statusCode, 200);
    assert.equal(capturedRedirectUri, "https://zenkai.devs.surf/api/oauth-anilist");

    // Fallback to https://localhost when no host header is provided
    capturedRedirectUri = "";
    const fallbackRes = makeRes();
    await oauthHandler(
      makeReq("/api/oauth?provider=anilist&code=auth-code-2", "GET", undefined, {}) as any,
      fallbackRes as any
    );
    assert.equal(fallbackRes.statusCode, 200);
    assert.equal(capturedRedirectUri, "https://localhost/api/oauth-anilist");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevClientId === undefined) delete process.env.ANILIST_CLIENT_ID;
    else process.env.ANILIST_CLIENT_ID = prevClientId;
    if (prevClientSecret === undefined) delete process.env.ANILIST_CLIENT_SECRET;
    else process.env.ANILIST_CLIENT_SECRET = prevClientSecret;
    if (prevRedirect === undefined) delete process.env.ANILIST_REDIRECT_URI;
    else process.env.ANILIST_REDIRECT_URI = prevRedirect;
  }
});

// ── 2. Subtitle auto-translation degraded handling ───────────

test("Subtitle auto-translation surfaces degraded notice instead of falsely claiming Translated (XX)", async () => {
  clearSubtitleTranslationMemoryCache();

  // Unconfigured server returns degraded: true with translatedCount: 0
  const unconfigured = await translateSubtitleCues(
    {
      episodeId: "ep-degraded-1",
      targetLang: "es",
      cues: [{ start: 0, end: 2, text: "Hello" }],
    },
    {}
  );
  assert.equal(unconfigured.degraded, true);
  assert.equal(unconfigured.translatedCount, 0);
  assert.ok(unconfigured.notice && unconfigured.notice.includes("TRANSLATE_API_URL"));

  // Upstream total failure returns honest unavailable notice
  const failedUpstream = await translateSubtitleCues(
    {
      episodeId: "ep-degraded-2",
      targetLang: "fr",
      cues: [{ start: 0, end: 2, text: "Hello" }],
    },
    { TRANSLATE_API_URL: "https://translate.example/api" },
    (async () => new Response("error", { status: 503 })) as unknown as typeof fetch
  );
  assert.equal(failedUpstream.degraded, true);
  assert.equal(failedUpstream.translatedCount, 0);
  assert.ok(failedUpstream.notice && /unavailable/i.test(failedUpstream.notice));

  // Client helper propagates degraded + translatedCount and never caches degraded result
  let calls = 0;
  const mockFetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify(unconfigured), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const clientRes = await translateSubtitlesWithCache({
    episodeId: "ep-degraded-1",
    targetLang: "es",
    cues: [{ start: 0, end: 2, text: "Hello" }],
    fetchImpl: mockFetch,
  });
  assert.equal(clientRes.degraded, true);
  assert.equal(clientRes.translatedCount, 0);
  assert.equal(calls, 1);

  const degradedFeedback = resolveSubtitleTranslationFeedback("es", clientRes);
  assert.equal(degradedFeedback.applied, false);
  assert.ok(!degradedFeedback.badge.includes("Translated (ES)"));
  assert.equal(degradedFeedback.badge, unconfigured.notice);
  assert.equal(degradedFeedback.notice, unconfigured.notice);

  // Healthy translation still shows Translated (ES)
  const okFeedback = resolveSubtitleTranslationFeedback("es", {
    fromCache: false,
    degraded: false,
    notice: null,
    translatedCount: 1,
  });
  assert.equal(okFeedback.applied, true);
  assert.equal(okFeedback.badge, "Translated (ES)");
  assert.equal(okFeedback.notice, null);
});

// ── 3. AI Sign Lens imageDataUrl validation, Vision OCR wiring & degraded UI ──

test("AI Sign Lens validates imageDataUrl, wires configured Vision OCR, and surfaces degraded state", async () => {
  clearMemoryCachedFrames();
  clearTranslateFrameCache();

  assert.equal(sanitizeImageDataUrl("data:image/jpeg;base64,AAAA"), "data:image/jpeg;base64,AAAA");
  assert.equal(sanitizeImageDataUrl("data:image/png;base64,iVBORw0="), "data:image/png;base64,iVBORw0=");
  assert.equal(sanitizeImageDataUrl("https://evil.example/a.jpg"), null);
  assert.equal(sanitizeImageDataUrl("data:text/html;base64,PHNjcmlwdD4="), null);

  // Unconfigured Vision OCR returns degraded: true with honest notice
  const unconfigured = await translateFrameWithVision(
    {
      cacheKey: "lens:ep1:12:en:0123456789abcdef",
      hash: "0123456789abcdef",
      targetLang: "en",
      imageDataUrl: "data:image/jpeg;base64,AAAA",
    },
    {}
  );
  assert.equal(unconfigured.degraded, true);
  assert.equal(unconfigured.source, "fallback");
  assert.ok(unconfigured.notice && unconfigured.notice.includes("VISION_OCR_API_URL"));

  const degradedSummary = getSignLensStatusSummary({
    cacheKey: unconfigured.cacheKey,
    cached: false,
    degraded: unconfigured.degraded,
    source: unconfigured.source,
    targetLang: "en",
    overlays: [],
    notice: unconfigured.notice,
  });
  assert.equal(degradedSummary.degraded, true);
  assert.equal(degradedSummary.headline, "Live Vision OCR unavailable");
  assert.equal(degradedSummary.detail, unconfigured.notice);

  // Configured Vision OCR forwards imageDataUrl and returns overlays
  let forwardedImage = "";
  let forwardedAuth = "";
  const configured = await translateFrameWithVision(
    {
      cacheKey: "lens:ep1:12:en:fedcba9876543210",
      hash: "fedcba9876543210",
      targetLang: "en",
      imageDataUrl: "data:image/jpeg;base64,BBBB",
    },
    {
      VISION_OCR_API_URL: "https://vision.example/ocr",
      VISION_OCR_API_KEY: "vision-secret",
    },
    (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      forwardedAuth = headers?.authorization ?? "";
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { imageDataUrl?: string };
      forwardedImage = parsed.imageDataUrl ?? "";
      return new Response(
        JSON.stringify({
          overlays: [
            {
              id: "s1",
              originalText: "立入禁止",
              translatedText: "Keep Out",
              box: { x: 0.2, y: 0.3, width: 0.25, height: 0.1 },
              confidence: 0.94,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch
  );
  assert.equal(forwardedImage, "data:image/jpeg;base64,BBBB");
  assert.equal(forwardedAuth, "Bearer vision-secret");
  assert.equal(configured.degraded, false);
  assert.equal(configured.source, "vision-api");
  assert.equal(configured.overlays.length, 1);
  assert.equal(configured.overlays[0].translatedText, "Keep Out");

  // api/translate rejects malformed imageDataUrl with 400 and returns degraded: true when unconfigured
  const badImgRes = makeRes();
  await translateHandler(
    makeReq(
      "/api/translate?target=frame",
      "POST",
      JSON.stringify({
        hash: "0123456789abcdef",
        targetLang: "en",
        imageDataUrl: "not-a-data-url",
      })
    ) as any,
    badImgRes as any
  );
  assert.equal(badImgRes.statusCode, 400);
  assert.equal(JSON.parse(badImgRes.body).error, "Invalid imageDataUrl");

  const clientDegraded = await translateVideoFrame({
    dataUrl: "data:image/jpeg;base64,CCCC",
    cacheKey: "abcdef0011223344",
    targetLang: "en",
    fetchFn: (async () =>
      new Response(JSON.stringify(unconfigured), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch,
  });
  assert.equal(clientDegraded.degraded, true);
  assert.equal(clientDegraded.source, "fallback");
});

// ── 4. Companion TV Remote readiness states ──────────────────

test("Companion Remote readiness gates commands on Supabase config, auth, channel, and peers", () => {
  const unconfigured = resolveCompanionRemoteReadiness({
    supabaseConfigured: false,
    signedIn: false,
    channelStatus: "disconnected",
    remoteDevicesCount: 0,
  });
  assert.equal(unconfigured.canSend, false);
  assert.equal(unconfigured.status, "unconfigured");
  assert.ok(/not configured/i.test(unconfigured.headline));

  const signedOut = resolveCompanionRemoteReadiness({
    supabaseConfigured: true,
    signedIn: false,
    channelStatus: "disconnected",
    remoteDevicesCount: 0,
  });
  assert.equal(signedOut.canSend, false);
  assert.equal(signedOut.status, "signed-out");
  assert.ok(/sign in/i.test(signedOut.headline));

  const connecting = resolveCompanionRemoteReadiness({
    supabaseConfigured: true,
    signedIn: true,
    channelStatus: "connecting",
    remoteDevicesCount: 0,
  });
  assert.equal(connecting.canSend, false);
  assert.equal(connecting.status, "connecting");

  const disconnected = resolveCompanionRemoteReadiness({
    supabaseConfigured: true,
    signedIn: true,
    channelStatus: "disconnected",
    remoteDevicesCount: 1,
  });
  assert.equal(disconnected.canSend, false);
  assert.equal(disconnected.status, "disconnected");

  const noPeers = resolveCompanionRemoteReadiness({
    supabaseConfigured: true,
    signedIn: true,
    channelStatus: "connected",
    remoteDevicesCount: 0,
  });
  assert.equal(noPeers.canSend, false);
  assert.equal(noPeers.status, "no-peers");
  assert.ok(/no paired screen/i.test(noPeers.headline));

  const ready = resolveCompanionRemoteReadiness({
    supabaseConfigured: true,
    signedIn: true,
    channelStatus: "connected",
    remoteDevicesCount: 1,
  });
  assert.equal(ready.canSend, true);
  assert.equal(ready.status, "ready");
});

test("CompanionRemoteDrawer renders actionable status and disables controls when unconfigured/disconnected", () => {
  useAuthStore.getState().setSession(null);
  publishRemoteChannelStatus("disconnected");
  publishRemoteDevices([]);
  assert.equal(getRemoteChannelStatus(), "disconnected");

  const html = renderToStaticMarkup(
    React.createElement(CompanionRemoteDrawer, {
      open: true,
      onClose: () => {},
      currentAnimeId: "anime-1",
      currentAnimeTitle: "Frieren",
      currentEpisode: 1,
    })
  );

  assert.ok(html.includes('data-testid="remote-connection-status"'));
  assert.ok(html.includes("disabled=\"\"") || html.includes("disabled"));
  assert.ok(!html.includes("Sent:"));
});
