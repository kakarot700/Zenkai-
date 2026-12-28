import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import oauthHandler from "../../api/oauth";
import themesHandler from "../../api/themes";
import translateHandler from "../../api/translate";
import utilHandler from "../../api/util";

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
  extraHeaders: Record<string, string> = {}
) {
  const emitter = new EventEmitter() as EventEmitter & {
    method: string;
    url: string;
    headers: Record<string, string>;
    socket: { remoteAddress: string };
    complete: boolean;
    [Symbol.asyncIterator]: () => AsyncGenerator<Buffer>;
  };
  emitter.method = method;
  emitter.url = url;
  emitter.headers = { host: "zenkai.test", ...extraHeaders };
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

function collectVercelApiFunctions(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith("_")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectVercelApiFunctions(full));
    } else if (entry.isFile() && /\.(ts|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

test("Vercel api/ directory stays within Hobby 12-function limit (<= 9 functions)", () => {
  const apiDir = path.resolve(process.cwd(), "api");
  const functions = collectVercelApiFunctions(apiDir);
  assert.ok(
    functions.length <= 9,
    `Expected <= 9 Vercel serverless functions in api/, found ${functions.length}: ${functions
      .map((f) => path.relative(apiDir, f))
      .join(", ")}`
  );
  assert.ok(functions.length <= 12, "Vercel Hobby plan hard limit is 12 serverless functions");
});

test("vercel.json rewrites preserve all legacy /api/* paths and target existing api/ functions", () => {
  const vercelJsonPath = path.resolve(process.cwd(), "vercel.json");
  const parsed = JSON.parse(fs.readFileSync(vercelJsonPath, "utf8")) as {
    rewrites?: Array<{ source: string; destination: string }>;
  };
  const rewrites = parsed.rewrites ?? [];
  const bySource = new Map(rewrites.map((r) => [r.source, r.destination]));

  const expectedLegacySources = [
    "/api/oauth-anilist",
    "/api/oauth-mal",
    "/api/translate-frame",
    "/api/translate-subtitles",
    "/api/theme-download",
    "/api/dict/jisho",
    "/api/discussion",
  ];

  for (const source of expectedLegacySources) {
    const destination = bySource.get(source);
    assert.ok(destination, `Missing vercel.json rewrite for ${source}`);
    const destPathname = new URL(destination, "https://zenkai.test").pathname;
    const targetFile = path.resolve(process.cwd(), `${destPathname.replace(/^\//, "")}.ts`);
    assert.ok(
      fs.existsSync(targetFile),
      `Rewrite destination ${destination} for ${source} does not match an existing file (${targetFile})`
    );
  }
});

test("api/oauth dispatches AniList and MAL via both rewrite query params and legacy paths", async () => {
  for (const [url, expectedProvider] of [
    ["/api/oauth?provider=anilist&action=status", "anilist"],
    ["/api/oauth-anilist?action=status", "anilist"],
    ["/api/oauth?provider=mal&action=status", "mal"],
    ["/api/oauth-mal?action=status", "mal"],
  ] as const) {
    const res = makeRes();
    await oauthHandler(makeReq(url, "GET") as any, res as any);
    assert.equal(res.statusCode, 200);
    const json = JSON.parse(res.body) as { provider: string };
    assert.equal(json.provider, expectedProvider);
  }

  const errRes = makeRes();
  await oauthHandler(makeReq("/api/oauth?provider=anilist&error=access_denied", "GET") as any, errRes as any);
  assert.equal(errRes.statusCode, 400);
  assert.deepEqual(JSON.parse(errRes.body), {
    ok: false,
    provider: "anilist",
    error: "access_denied",
  });

  const badJsonRes = makeRes();
  await oauthHandler(makeReq("/api/oauth?provider=mal", "POST", "{not-json") as any, badJsonRes as any);
  assert.equal(badJsonRes.statusCode, 400);
  assert.equal(JSON.parse(badJsonRes.body).provider, "mal");

  const preflightRes = makeRes();
  await oauthHandler(makeReq("/api/oauth?provider=mal", "OPTIONS") as any, preflightRes as any);
  assert.equal(preflightRes.statusCode, 204);

  const missingProviderRes = makeRes();
  await oauthHandler(makeReq("/api/oauth", "GET") as any, missingProviderRes as any);
  assert.equal(missingProviderRes.statusCode, 400);
});

test("api/translate dispatches frame and subtitle routes via both rewrite query params and legacy paths", async () => {
  for (const url of [
    "/api/translate?target=frame&hash=abcdef1234567890&lang=en",
    "/api/translate-frame?hash=abcdef1234567890&lang=en",
  ]) {
    const res = makeRes();
    await translateHandler(makeReq(url, "GET") as any, res as any);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-zenkai-cache"], "MISS");
    const json = JSON.parse(res.body) as { hit: boolean; hash: string };
    assert.equal(json.hit, false);
    assert.equal(json.hash, "abcdef1234567890");
  }

  const framePostRes = makeRes();
  await translateHandler(
    makeReq(
      "/api/translate?target=frame",
      "POST",
      JSON.stringify({ hash: "abcdef1234567890", targetLang: "en" })
    ) as any,
    framePostRes as any
  );
  assert.equal(framePostRes.statusCode, 200);
  assert.equal(framePostRes.headers["x-zenkai-cache"], "MISS");

  const subMethodRes = makeRes();
  await translateHandler(makeReq("/api/translate?target=subtitles", "GET") as any, subMethodRes as any);
  assert.equal(subMethodRes.statusCode, 405);
  assert.equal(subMethodRes.headers.allow, "POST, OPTIONS");

  for (const url of ["/api/translate?target=subtitles", "/api/translate-subtitles"]) {
    const subPostRes = makeRes();
    await translateHandler(
      makeReq(
        url,
        "POST",
        JSON.stringify({ episodeId: "ep-1", targetLang: "es", cues: [] })
      ) as any,
      subPostRes as any
    );
    assert.equal(subPostRes.statusCode, 200);
    const payload = JSON.parse(subPostRes.body) as { targetLang: string; cues: unknown[] };
    assert.equal(payload.targetLang, "es");
    assert.deepEqual(payload.cues, []);
  }

  const unknownTargetRes = makeRes();
  await translateHandler(makeReq("/api/translate", "GET") as any, unknownTargetRes as any);
  assert.equal(unknownTargetRes.statusCode, 400);
});

test("api/themes dispatches both /api/themes and /api/theme-download", async () => {
  for (const url of ["/api/themes?mode=download", "/api/theme-download"]) {
    const res = makeRes();
    await themesHandler(makeReq(url, "GET") as any, res as any);
    assert.equal(res.statusCode, 400);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.body, "A song title is required.");
  }

  const dlMethodRes = makeRes();
  await themesHandler(makeReq("/api/themes?mode=download", "POST") as any, dlMethodRes as any);
  assert.equal(dlMethodRes.statusCode, 405);

  const themesBadRes = makeRes();
  await themesHandler(makeReq("/api/themes", "GET") as any, themesBadRes as any);
  assert.equal(themesBadRes.statusCode, 400);
  assert.deepEqual(JSON.parse(themesBadRes.body), { ok: false, tracks: [] });
});

test("api/util dispatches Jisho and discussion routes via both rewrite query params and legacy paths", async () => {
  for (const url of ["/api/util?route=jisho", "/api/dict/jisho"]) {
    const headRes = makeRes();
    await utilHandler(makeReq(url, "HEAD") as any, headRes as any);
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.body, "");

    const badRes = makeRes();
    await utilHandler(makeReq(url, "GET") as any, badRes as any);
    assert.equal(badRes.statusCode, 400);
    assert.equal(JSON.parse(badRes.body).error, "Missing required query parameter: keyword");
  }

  for (const url of ["/api/util?route=discussion", "/api/discussion"]) {
    const headRes = makeRes();
    await utilHandler(makeReq(url, "HEAD") as any, headRes as any);
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.body, "");

    const badRes = makeRes();
    await utilHandler(makeReq(url, "GET") as any, badRes as any);
    assert.equal(badRes.statusCode, 400);
    assert.equal(JSON.parse(badRes.body).error, "Missing required query parameter: title");
  }

  const methodRes = makeRes();
  await utilHandler(makeReq("/api/util?route=discussion", "POST") as any, methodRes as any);
  assert.equal(methodRes.statusCode, 405);
  assert.equal(methodRes.headers.allow, "GET, HEAD, OPTIONS");

  const unknownRes = makeRes();
  await utilHandler(makeReq("/api/util", "GET") as any, unknownRes as any);
  assert.equal(unknownRes.statusCode, 400);
});
