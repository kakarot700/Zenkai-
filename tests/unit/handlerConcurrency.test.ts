import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { setHostResolver } from "../../src/server/guard.js";
import { DIRECT_EXTRACTOR_SPECS } from "../../src/lib/nativeSource";
import nodeSourceHandler, {
  clearSourceCache,
  runWave as runNodeWave,
  type RaceCandidate as NodeRaceCandidate,
} from "../../api/source";
import {
  runWave as runEdgeWave,
  onRequest as edgeSourceHandler,
  type RaceCandidate as EdgeRaceCandidate,
} from "../../functions/api/source";
import nodeThemesHandler, { clearThemesCache } from "../../api/themes";
import {
  clearThemesInflight,
  onRequest as edgeThemesHandler,
} from "../../functions/api/themes";
import {
  SEGMENTS_IN_FLIGHT,
  buildEdgeEpisodeOptions,
  onRequest as edgeEpisodeHandler,
} from "../../functions/api/episode";

setHostResolver(async () => [{ address: "203.0.113.42", family: 4 }]);

function makeCandidates(count: number): EdgeRaceCandidate[] {
  const specs = Object.entries(DIRECT_EXTRACTOR_SPECS);
  const out: EdgeRaceCandidate[] = [];
  for (let i = 0; i < count; i += 1) {
    const [id, spec] = specs[i % specs.length];
    out.push({
      id: `${id}-${i}`,
      label: `Provider ${i}`,
      spec,
      idVal: String(1000 + i),
      keyParam: spec.keyed === "mal" ? "mal" : "ani",
    });
  }
  return out;
}

function makeFakeNodeReqRes(url: string) {
  const req = Object.assign(new EventEmitter(), {
    method: "GET",
    url,
    headers: { host: "otaku.test" },
    complete: false,
  });
  const state = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: "",
    writableEnded: false,
  };
  const res = new EventEmitter() as EventEmitter & {
    state: typeof state;
    statusCode: number;
    writableEnded: boolean;
    setHeader(key: string, value: string): void;
    end(body?: string): void;
  };
  res.state = state;
  Object.defineProperty(res, "statusCode", {
    get: () => state.statusCode,
    set: (v: number) => {
      state.statusCode = v;
    },
  });
  Object.defineProperty(res, "writableEnded", {
    get: () => state.writableEnded,
  });
  res.setHeader = (key: string, value: string) => {
    state.headers[key.toLowerCase()] = value;
  };
  res.end = (body?: string) => {
    state.body = body ?? "";
    state.writableEnded = true;
  };
  return { req, res, state };
}

function buildMalThemesHtml(opCount: number, edCount: number): string {
  const ops = Array.from({ length: opCount }, (_, i) => {
    const n = i + 1;
    return `<tr><td><span class="theme-song-title">"Opening Theme ${n}"</span> <span class="theme-song-artist">by Artist OP${n}</span> <span class="theme-song-episode">(eps ${n}-${n + 10})</span></td></tr>`;
  }).join("");
  const eds = Array.from({ length: edCount }, (_, i) => {
    const n = i + 1;
    return `<tr><td><span class="theme-song-title">"Ending Theme ${n}"</span> <span class="theme-song-artist">by Artist ED${n}</span> <span class="theme-song-episode">(eps ${n}-${n + 10})</span></td></tr>`;
  }).join("");
  return `
    <div class="theme-songs js-theme-songs opnening"><table>${ops}</table></div>
    <div class="theme-songs js-theme-songs ending"><table>${eds}</table></div>
  `;
}

function buildYoutubeSearchHtml(videoId: string, title: string, author: string): string {
  const payload = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      videoRenderer: {
                        videoId,
                        title: { runs: [{ text: title }] },
                        lengthText: { simpleText: "3:45" },
                        ownerText: { runs: [{ text: author }] },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
  return `<html><script>var ytInitialData = ${JSON.stringify(payload)};</script></html>`;
}

// ── 1. runWave aborts losing probes (Edge & Node) ────────────────────────────────

test("Edge runWave aborts all remaining candidate AbortSignals when winner settles after grace window", async () => {
  const candidates = makeCandidates(5);
  const signals = new Map<string, AbortSignal>();

  const result = await runEdgeWave(candidates, "1", "sub", 2_000, 40, {
    maxConcurrency: 5,
    resolver: async (_host, _keyed, id, _ep, _lang, signal) => {
      if (signal) signals.set(id, signal);
      if (id === "1000") {
        await new Promise((r) => setTimeout(r, 10));
        return { ok: true, source: { playlist: "https://cdn.test/win.m3u8", tracks: [] } };
      }
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, reason: "unavailable" }), 1_500);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve({ ok: false, reason: "unavailable" });
          },
          { once: true }
        );
      });
    },
  });

  assert.ok(result, "expected a winning wave result");
  assert.equal(result.winner.source.playlist, "https://cdn.test/win.m3u8");
  assert.equal(signals.size, 5, "all 5 candidates started");
  for (const [id, sig] of signals) {
    if (id === "1000") continue;
    assert.equal(sig.aborted, true, `losing candidate ${id} signal must be aborted after finish()`);
  }
});

test("Node runWave aborts all remaining candidate AbortSignals when winner settles after grace window", async () => {
  const candidates = makeCandidates(5) as NodeRaceCandidate[];
  const signals = new Map<string, AbortSignal>();

  const result = await runNodeWave(candidates, "1", "sub", 2_000, 40, {
    maxConcurrency: 5,
    resolver: async (_host, _keyed, id, _ep, _lang, signal) => {
      if (signal) signals.set(id, signal);
      if (id === "1001") {
        await new Promise((r) => setTimeout(r, 10));
        return { ok: true, source: { playlist: "https://cdn.test/node-win.m3u8", tracks: [] } };
      }
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, reason: "unavailable" }), 1_500);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve({ ok: false, reason: "unavailable" });
          },
          { once: true }
        );
      });
    },
  });

  assert.ok(result, "expected a winning wave result");
  assert.equal(result.winner.source.playlist, "https://cdn.test/node-win.m3u8");
  assert.equal(signals.size, 5);
  for (const [id, sig] of signals) {
    if (id === "1001") continue;
    assert.equal(sig.aborted, true, `losing candidate ${id} signal must be aborted after finish()`);
  }
});

// ── 2. Edge Wave 2 concurrency cap (<= 5) and stops scheduling after winner ─────

test("Edge runWave Wave 2 with 14 candidates never exceeds 5 concurrent resolveSingle calls and stops scheduling after settlement", async () => {
  const candidates = makeCandidates(14);
  let active = 0;
  let peak = 0;
  let started = 0;
  const activeSignals: AbortSignal[] = [];

  const result = await runEdgeWave(candidates, "1", "sub", 3_000, 30, {
    maxConcurrency: 5,
    resolver: async (_host, _keyed, id, _ep, _lang, signal) => {
      started += 1;
      active += 1;
      peak = Math.max(peak, active);
      if (signal) activeSignals.push(signal);
      try {
        // First 2 candidates fail quickly so pool pulls candidates 5 and 6;
        // candidate 6 ("1006") wins! Remaining candidates (7..13) must never start.
        if (id === "1000" || id === "1001") {
          await new Promise((r) => setTimeout(r, 10));
          return { ok: false, reason: "unavailable" };
        }
        if (id === "1006") {
          await new Promise((r) => setTimeout(r, 15));
          return { ok: true, source: { playlist: "https://cdn.test/wave2-win.m3u8", tracks: [] } };
        }
        return await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ ok: false, reason: "unavailable" }), 1_500);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve({ ok: false, reason: "unavailable" });
            },
            { once: true }
          );
        });
      } finally {
        active -= 1;
      }
    },
  });

  assert.ok(result, "Wave 2 should resolve with winner");
  assert.equal(result.winner.source.playlist, "https://cdn.test/wave2-win.m3u8");
  assert.ok(peak <= 5, `Wave 2 peak concurrency must be <= 5, got ${peak}`);
  assert.equal(peak, 5, "Wave 2 should utilize up to 5 concurrent slots");
  assert.ok(started < 14, `expected scheduler to stop pulling remaining candidates after win, started=${started}`);
  for (const sig of activeSignals) {
    assert.equal(sig.aborted, true, "all wave signals should be aborted after finish()");
  }
});

test("Edge /api/source propagates request.signal cancellation into active race probes", async (t) => {
  const original = globalThis.fetch;
  const probeSignals: AbortSignal[] = [];
  t.after(() => {
    globalThis.fetch = original;
  });

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal) probeSignals.push(init.signal);
    return await new Promise<Response>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 2_000);
      init?.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        },
        { once: true }
      );
    });
  }) as unknown as typeof fetch;

  const controller = new AbortController();
  const req = new Request("https://otaku.pages.dev/api/source?mode=race&mal=21&ani=21&ep=1&lang=sub", {
    signal: controller.signal,
  });

  const promise = edgeSourceHandler({ request: req, env: {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(probeSignals.length > 0, "at least one upstream probe started");
  controller.abort();

  const res = await promise;
  assert.equal(res.status, 200);
  for (const sig of probeSignals) {
    assert.equal(sig.aborted, true, "every upstream probe signal must abort when request.signal aborts");
  }
});

// ── 3. Node api/source.ts client close event aborts active upstream probes ───────

test("Node /api/source aborts active upstream probes when client emits close event", async (t) => {
  clearSourceCache();
  const original = globalThis.fetch;
  const capturedSignals: AbortSignal[] = [];
  t.after(() => {
    clearSourceCache();
    globalThis.fetch = original;
  });

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal) capturedSignals.push(init.signal);
    return await new Promise<Response>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 2_000);
      init?.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        },
        { once: true }
      );
    });
  }) as unknown as typeof fetch;

  const { req, res } = makeFakeNodeReqRes("/api/source?mode=race&mal=21&ani=21&ep=1&lang=sub");
  const done = nodeSourceHandler(req as any, res as any);

  await new Promise((r) => setTimeout(r, 25));
  assert.ok(capturedSignals.length > 0, "race should have launched upstream probes");
  assert.equal(capturedSignals.every((s) => !s.aborted), true, "probes should be active before close");

  req.emit("close");
  await done;

  for (const sig of capturedSignals) {
    assert.equal(sig.aborted, true, "active upstream probe must abort on client close");
  }
});

// ── 4. /api/themes coalescing + bounded concurrency (Edge <= 5, Node <= 6) ─────

test("Edge /api/themes coalesces 5 concurrent cold requests into 1 MAL fetch and caps YouTube concurrency at 5", async (t) => {
  clearThemesInflight();
  const original = globalThis.fetch;
  t.after(() => {
    clearThemesInflight();
    globalThis.fetch = original;
  });

  let malCalls = 0;
  let ytActive = 0;
  let ytPeak = 0;
  let ytTotal = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://myanimelist.net/anime/")) {
      malCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return new Response(buildMalThemesHtml(6, 6), { status: 200 });
    }
    if (url.startsWith("https://www.youtube.com/results")) {
      ytTotal += 1;
      ytActive += 1;
      ytPeak = Math.max(ytPeak, ytActive);
      const idNum = String(ytTotal).padStart(2, "0");
      try {
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          buildYoutubeSearchHtml(
            `VidId0000${idNum}`,
            `Fullmetal Alchemist Opening Theme ${ytTotal} Full`,
            `Artist OP${ytTotal} Official`
          ),
          { status: 200 }
        );
      } finally {
        ytActive -= 1;
      }
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const responses = await Promise.all(
    Array.from({ length: 5 }, () =>
      edgeThemesHandler({
        request: new Request("https://otaku.pages.dev/api/themes?mal=5114&title=Fullmetal+Alchemist"),
        env: {},
      })
    )
  );

  assert.equal(malCalls, 1, "5 concurrent cold requests must invoke fetchMalThemes exactly once");
  assert.ok(ytPeak <= 5, `Edge YouTube concurrency must stay <= 5, got ${ytPeak}`);
  assert.equal(ytPeak, 5, "Edge YouTube pool should run up to 5 concurrent fetches");

  for (const res of responses) {
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; tracks: unknown[] };
    assert.equal(body.ok, true);
    assert.ok(body.tracks.length > 0, "every coalesced caller should receive tracks");
  }
});

test("Node /api/themes coalesces 5 concurrent cold requests into 1 MAL fetch and caps YouTube concurrency at 6", async (t) => {
  clearThemesCache();
  const original = globalThis.fetch;
  t.after(() => {
    clearThemesCache();
    globalThis.fetch = original;
  });

  let malCalls = 0;
  let ytActive = 0;
  let ytPeak = 0;
  let ytTotal = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://myanimelist.net/anime/")) {
      malCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return new Response(buildMalThemesHtml(6, 6), { status: 200 });
    }
    if (url.startsWith("https://www.youtube.com/results")) {
      ytTotal += 1;
      ytActive += 1;
      ytPeak = Math.max(ytPeak, ytActive);
      const idNum = String(ytTotal).padStart(2, "0");
      try {
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          buildYoutubeSearchHtml(
            `NodeVid00${idNum}`,
            `Cowboy Bebop Opening Theme ${ytTotal} Full`,
            `Artist OP${ytTotal} Official`
          ),
          { status: 200 }
        );
      } finally {
        ytActive -= 1;
      }
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const pairs = Array.from({ length: 5 }, () =>
    makeFakeNodeReqRes("/api/themes?mal=1&title=Cowboy+Bebop")
  );
  await Promise.all(pairs.map(({ req, res }) => nodeThemesHandler(req as any, res as any)));

  assert.equal(malCalls, 1, "5 concurrent cold Node requests must invoke fetchMalThemes exactly once");
  assert.ok(ytPeak <= 6, `Node YouTube concurrency must stay <= 6, got ${ytPeak}`);
  assert.equal(ytPeak, 6, "Node YouTube pool should run up to 6 concurrent fetches");

  for (const { state } of pairs) {
    assert.equal(state.statusCode, 200);
    const body = JSON.parse(state.body) as { ok: boolean; tracks: unknown[] };
    assert.equal(body.ok, true);
    assert.ok(body.tracks.length > 0);
  }
});

test("Edge /api/themes does not abort shared lookup when 1 of 2 callers disconnects, but aborts when sole caller disconnects", async (t) => {
  clearThemesInflight();
  const original = globalThis.fetch;
  t.after(() => {
    clearThemesInflight();
    globalThis.fetch = original;
  });

  // Case A: 2 concurrent callers, caller 1 aborts -> caller 2 still completes
  let sharedSignal: AbortSignal | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://myanimelist.net/anime/")) {
      sharedSignal = init?.signal ?? undefined;
      await new Promise((r) => setTimeout(r, 40));
      return new Response(buildMalThemesHtml(1, 0), { status: 200 });
    }
    if (url.startsWith("https://www.youtube.com/results")) {
      return new Response(
        buildYoutubeSearchHtml("SharedVid01", "Trigun Opening Theme 1 Full", "Artist OP1 Official"),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = edgeThemesHandler({
    request: new Request("https://otaku.pages.dev/api/themes?mal=6&title=Trigun", { signal: c1.signal }),
    env: {},
  });
  const p2 = edgeThemesHandler({
    request: new Request("https://otaku.pages.dev/api/themes?mal=6&title=Trigun", { signal: c2.signal }),
    env: {},
  });

  await new Promise((r) => setTimeout(r, 10));
  c1.abort();
  const [, res2] = await Promise.all([p1, p2]);
  assert.equal(sharedSignal?.aborted, false, "shared lookup must NOT abort while another caller is active");
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as { ok: boolean; tracks: unknown[] };
  assert.ok(body2.tracks.length > 0);

  // Case B: sole caller aborts -> upstream fetch aborts
  let soleSignal: AbortSignal | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    soleSignal = init?.signal ?? undefined;
    return await new Promise<Response>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 2_000);
      init?.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        },
        { once: true }
      );
    });
  }) as unknown as typeof fetch;

  const sole = new AbortController();
  const pSole = edgeThemesHandler({
    request: new Request("https://otaku.pages.dev/api/themes?mal=7&title=Witch+Hunter", { signal: sole.signal }),
    env: {},
  });
  await new Promise((r) => setTimeout(r, 15));
  sole.abort();
  await pSole;
  assert.equal(soleSignal?.aborted, true, "sole caller abort must cancel upstream lookup");
});

// ── 5. Edge /api/episode concurrency fixed at 5 + request.signal abort ──────────

test("Edge /api/episode configures saveEpisode with fixed concurrency 5, adaptive false, and never exceeds 5 simultaneous segment fetches", async (t) => {
  assert.equal(SEGMENTS_IN_FLIGHT, 5);

  const signal = new AbortController().signal;
  const opts = buildEdgeEpisodeOptions({
    mediaUrl: "https://cdn.example.com/media.m3u8",
    basename: "Episode 1",
    range: null,
    subtitleUrl: null,
    signal,
  });
  assert.equal(opts.concurrency, 5);
  assert.equal(opts.minConcurrency, 5);
  assert.equal(opts.maxConcurrency, 5);
  assert.equal(opts.adaptive, false);
  assert.equal(opts.signal, signal);

  // Probe endpoint reports inFlight: 5
  const probeRes = await edgeEpisodeHandler({
    request: new Request("https://otaku.pages.dev/api/episode?probe=1"),
    env: {},
  });
  assert.equal(probeRes.status, 200);
  const probeBody = (await probeRes.json()) as { ok: boolean; inFlight: number };
  assert.equal(probeBody.ok, true);
  assert.equal(probeBody.inFlight, 5);

  // End-to-end 12-segment download never exceeds 5 simultaneous segment fetches
  const segmentFixture = readFileSync(new URL("../fixtures/segment.mpegts", import.meta.url));
  const playlistLines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    ...Array.from({ length: 12 }, (_, i) => `#EXTINF:6.0,\nhttps://cdn.example.com/seg-${i}.ts`),
    "#EXT-X-ENDLIST",
  ].join("\n");

  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  let segActive = 0;
  let segPeak = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("media.m3u8")) {
      return new Response(playlistLines, { status: 200 });
    }
    if (url.endsWith(".ts")) {
      segActive += 1;
      segPeak = Math.max(segPeak, segActive);
      try {
        await new Promise((r) => setTimeout(r, 15));
        return new Response(segmentFixture, { status: 200 });
      } finally {
        segActive -= 1;
      }
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const dlRes = await edgeEpisodeHandler({
    request: new Request(
      `https://otaku.pages.dev/api/episode?u=${encodeURIComponent("https://cdn.example.com/media.m3u8")}&name=TestEp`
    ),
    env: {},
  });
  assert.equal(dlRes.status, 200);
  assert.ok(segPeak <= 5, `Edge /api/episode segment concurrency must stay <= 5, got ${segPeak}`);
  assert.equal(segPeak, 5, "Edge /api/episode should utilize the 5-slot segment pool");
});

test("Edge /api/episode cancels active segment fetches when request.signal aborts", async (t) => {
  const playlistLines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    ...Array.from({ length: 8 }, (_, i) => `#EXTINF:6.0,\nhttps://cdn.example.com/abort-seg-${i}.ts`),
    "#EXT-X-ENDLIST",
  ].join("\n");

  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const segmentSignals: AbortSignal[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("media.m3u8")) {
      return new Response(playlistLines, { status: 200 });
    }
    if (url.endsWith(".ts")) {
      if (init?.signal) segmentSignals.push(init.signal);
      return await new Promise<Response>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), 2_000);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          },
          { once: true }
        );
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const controller = new AbortController();
  const req = new Request(
    `https://otaku.pages.dev/api/episode?u=${encodeURIComponent("https://cdn.example.com/media.m3u8")}&name=AbortEp`,
    { signal: controller.signal }
  );

  const pending = edgeEpisodeHandler({ request: req, env: {} });
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(segmentSignals.length > 0 && segmentSignals.length <= 5, `expected 1..5 active segments, got ${segmentSignals.length}`);

  controller.abort();
  const res = await pending;
  assert.equal(res.status, 502);
  for (const sig of segmentSignals) {
    assert.equal(sig.aborted, true, "active segment fetch must abort when request.signal aborts");
  }
});

test("Edge and Node /api/themes do not coalesce distinct songs or native query params", async (t) => {
  clearThemesInflight();
  clearThemesCache();
  const original = globalThis.fetch;
  t.after(() => {
    clearThemesInflight();
    clearThemesCache();
    globalThis.fetch = original;
  });

  let edgeCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://www.youtube.com/results")) {
      edgeCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      const q = new URL(url).searchParams.get("search_query") ?? "";
      if (q.includes("SongAlpha")) {
        return new Response(
          buildYoutubeSearchHtml("AlphaVid001", "Frieren SongAlpha Opening Full", "Artist Alpha"),
          { status: 200 }
        );
      }
      if (q.includes("SongBeta")) {
        return new Response(
          buildYoutubeSearchHtml("BetaVid0002", "Frieren SongBeta Ending Full", "Artist Beta"),
          { status: 200 }
        );
      }
      return new Response("<html></html>", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const [edgeA, edgeB] = await Promise.all([
    edgeThemesHandler({
      request: new Request("https://otaku.pages.dev/api/themes?title=Frieren&songs=SongAlpha"),
      env: {},
    }),
    edgeThemesHandler({
      request: new Request("https://otaku.pages.dev/api/themes?title=Frieren&songs=SongBeta"),
      env: {},
    }),
  ]);
  const bodyA = (await edgeA.json()) as { ok: boolean; tracks: { youtubeId: string }[] };
  const bodyB = (await edgeB.json()) as { ok: boolean; tracks: { youtubeId: string }[] };
  assert.equal(bodyA.ok, true);
  assert.equal(bodyB.ok, true);
  assert.ok(edgeCalls >= 2, "distinct songs params must trigger separate lookups");
  assert.notEqual(bodyA.tracks[0]?.youtubeId, bodyB.tracks[0]?.youtubeId);

  const req1 = makeFakeNodeReqRes("/api/themes?title=Frieren&songs=SongAlpha");
  const req2 = makeFakeNodeReqRes("/api/themes?title=Frieren&songs=SongBeta");
  await Promise.all([
    nodeThemesHandler(req1.req as any, req1.res as any),
    nodeThemesHandler(req2.req as any, req2.res as any),
  ]);
  const nodeA = JSON.parse(req1.res.state.body) as { ok: boolean; tracks: { youtubeId: string }[] };
  const nodeB = JSON.parse(req2.res.state.body) as { ok: boolean; tracks: { youtubeId: string }[] };
  assert.equal(nodeA.ok, true);
  assert.equal(nodeB.ok, true);
  assert.notEqual(nodeA.tracks[0]?.youtubeId, nodeB.tracks[0]?.youtubeId);
});

