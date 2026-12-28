// ─────────────────────────────────────────────────────────────
//  An episode as a real download, handed to the browser's own manager.
//
//  The in-page pipeline assembles the file in JavaScript, which means the
//  tab has to stay open and the phone has to hold the episode in memory. If
//  the same work happens here, the URL itself is the file: Chrome downloads
//  it, shows its own progress and a "download complete" notification, and
//  keeps going when the page is closed.
//
//  It is also faster in the ways that matter: server-to-server segment
//  fetches are not subject to CORS, the connection pool is ours (twelve, not
//  the browser's six per host), and the phone does no work at all.
//
//  Deliberately narrow, like the relay: GET only, one public https playlist,
//  and nothing that is not a media playlist.
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import { fetchUpstream, targetUrl } from "./media.js";
import type { DiskSink } from "../src/lib/diskSink.js";
import { saveEpisode, type TimeRange } from "../src/lib/episodeDownload.js";

import { applyCorsHeaders, handleCorsPreflight, rateLimit } from "../src/server/guard.js";

/**
 * How long this function may run. A 1080p episode on a slow link can take
 * minutes, and the platform default is shorter than the design assumes, so it
 * is pinned here rather than inherited. Vercel reads this export; other hosts
 * ignore it, which is exactly the behaviour we want.
 */
export const config = { maxDuration: 300 };

/** Segments stream through here; only the finished file is written out. */
const SEGMENTS_IN_FLIGHT = 12;

/**
 * Past this the sheet is told to go lower.
 *
 * The file is assembled in memory *and then* streamed out, so keeping the
 * ceiling at 200 MB with at most 12 segments in flight leaves comfortable
 * headroom inside the 1024 MB Vercel function limit while still covering
 * standard 720p episodes.
 */
const MAX_BYTES = 200 * 1024 * 1024;

/** Vercel closes the connection on its own schedule; write in blocks. */
const WRITE_CHUNK = 1024 * 1024;

/** How long a write may stay un-drained before the transfer is called dead. */
const DRAIN_TIMEOUT_MS = 60_000;

/**
 * The player's headers, so a hotlink-checked CDN answers us — and, for the
 * hosts that refuse a Referer they did not issue, a second plain attempt.
 * Always routed through `fetchUpstream` so every hop enforces `isPublicHost()`
 * and manual redirect validation (zero SSRF bypass).
 */
const serverFetch: typeof fetch = async (input, init) => {
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const target = targetUrl(url);
  if (!target) {
    throw new Error("Blocked non-public URL.");
  }
  const extra = init?.headers as Record<string, string> | undefined;
  const extraHeaders = extra && Object.keys(extra).length ? extra : undefined;
  return fetchUpstream(target, {
    method: init?.method ?? "GET",
    signal: init?.signal,
    extraHeaders,
  });
};

const clamp = (raw: string | null): number | null => {
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
};

/** A filename a browser will accept: quoted ASCII, with the real one alongside. */
const disposition = (name: string): string => {
  const fallback = name.replace(/[^\x20-\x7e]/g, "").replace(/["\\]/g, "").trim() || "episode.mp4";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

/**
 * True when server-side MP4 episode assembly is disabled via environment
 * variable (`DISABLE_SERVER_EPISODE_DOWNLOAD=1` or `"true"`), allowing web
 * downloads to fall back to the zero-RAM in-browser DiskSink pipeline instead
 * of uncached ~200 MB origin relays.
 */
export function isServerEpisodeDownloadDisabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = env.DISABLE_SERVER_EPISODE_DOWNLOAD?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (handleCorsPreflight(req, res, "GET, OPTIONS")) return;
  applyCorsHeaders(req, res);

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("allow", "GET, OPTIONS");
    res.end("Method not allowed");
    return;
  }

  const disabled = isServerEpisodeDownloadDisabled();
  const url = new URL(req.url ?? "/", "https://local.invalid");
  if (url.searchParams.get("probe")) {
    // The sheet asks whether this deployment has functions before offering
    // the native button; a static host would answer with its own HTML.
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    if (disabled) {
      res.end(JSON.stringify({ ok: false, disabled: true }));
      return;
    }
    res.end(JSON.stringify({ ok: true, inFlight: SEGMENTS_IN_FLIGHT, maxBytes: MAX_BYTES }));
    return;
  }

  if (disabled) {
    res.statusCode = 503;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(
      JSON.stringify({
        ok: false,
        error:
          "Server-side episode downloads are disabled on this deployment; use the in-browser download instead.",
      })
    );
    return;
  }

  /**
   * A HEAD here would mean assembling the whole episode to learn its length,
   * for a request that cannot carry the body. That is minutes of CPU and
   * hundreds of megabytes of memory spent on nothing — and a crawler or a link
   * checker does it by accident. The endpoint advertises this with 405 above.
   */
  if (req.method === "HEAD") {
    res.statusCode = 405;
    res.setHeader("allow", "GET");
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("HEAD is not supported: the length is only known after the file is built.");
    return;
  }

  const budget = rateLimit(req);
  if (!budget.allowed) {
    res.statusCode = 429;
    res.setHeader("retry-after", String(budget.retryAfterSeconds));
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("Too many downloads requested from this client; slow down.");
    return;
  }

  let playlist = targetUrl(url.searchParams.get("u"));
  const rawHost = req.headers?.host;
  const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (playlist?.pathname === "/api/media" && host) {
    // The in-page probe may have discovered the playlist through our relay;
    // Chrome then hands that same-origin URL to this endpoint. Unwrap only our
    // own host's relay route, and validate the embedded upstream URL again.
    try {
      if (playlist.origin === new URL(`https://${host}`).origin) {
        playlist = targetUrl(playlist.searchParams.get("u"));
      }
    } catch {
      playlist = null;
    }
  }
  const isSupportedPlaylist = (u: URL): boolean =>
    /\.m3u8?(\?|$)/i.test(u.pathname) ||
    /\/master\.txt(\?|$)/i.test(u.pathname) ||
    (u.hostname.toLowerCase() === "kuroko.cc" && /^\/p\/[A-Za-z0-9_-]{12,}$/.test(u.pathname));

  if (!playlist || !isSupportedPlaylist(playlist)) {
    res.statusCode = 400;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("A media playlist URL (.m3u8) is required.");
    return;
  }

  const from = clamp(url.searchParams.get("from"));
  const to = clamp(url.searchParams.get("to"));
  const range: TimeRange | null = from !== null && to !== null && to > from ? { start: from, end: to } : null;
  const subtitle = targetUrl(url.searchParams.get("sub"));
  const stem = (url.searchParams.get("name") ?? "Otaku episode").slice(0, 120);

  const clientAbort = new AbortController();
  let closed = false;
  const onClientClose = () => {
    closed = true;
    if (!res.writableEnded && !clientAbort.signal.aborted) {
      clientAbort.abort(new Error("Client disconnected"));
    }
  };
  if (typeof req.on === "function") req.on("close", onClientClose);
  if (typeof res.on === "function") res.on("close", onClientClose);

  // The sidecar subtitle is its own small download, shifted to match a clip.
  if (url.searchParams.get("only") === "vtt") {
    if (!subtitle) {
      res.statusCode = 400;
      res.end("A subtitle URL is required.");
      return;
    }
    try {
      const response = await serverFetch(subtitle, { signal: clientAbort.signal });
      const { shiftVtt } = await import("../src/lib/subtitles.js");
      const text = shiftVtt(await response.text(), range?.start ?? 0);
      const name = `${stem}${range ? " - clip" : ""}.vtt`;
      res.statusCode = 200;
      res.setHeader("content-type", "text/vtt; charset=utf-8");
      res.setHeader("content-disposition", disposition(name));
      res.setHeader("cache-control", "no-store");
      res.end(text);
    } catch {
      if (!clientAbort.signal.aborted) {
        res.statusCode = 502;
        res.end("Could not read that subtitle file.");
      }
    }
    return;
  }

  const streamFilename = `${stem}${range ? " - clip" : ""}.mp4`;
  let streamedBytes = 0;
  let headersCommitted = false;

  const writeWithBackpressure = (chunk: Uint8Array): Promise<void> =>
    new Promise((resolve, reject) => {
      if (closed) {
        resolve();
        return;
      }
      if (!headersCommitted) {
        headersCommitted = true;
        res.statusCode = 200;
        res.setHeader("content-type", "video/mp4");
        res.setHeader("content-disposition", disposition(streamFilename));
        res.setHeader("cache-control", "no-store");
      }
      if (res.write(chunk)) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("The client stopped reading."));
      }, DRAIN_TIMEOUT_MS);
      if (typeof timer === "object" && typeof (timer as NodeJS.Timeout).unref === "function") {
        (timer as NodeJS.Timeout).unref();
      }
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        clearTimeout(timer);
        if (typeof res.off === "function") {
          res.off("drain", onDrain);
          res.off("close", onClose);
        }
      };
      res.once("drain", onDrain);
      res.once("close", onClose);
    });

  // Bounded-window streaming DiskSink: writes each remuxed chunk straight to the
  // HTTP response with backpressure instead of buffering 200 MB in RAM.
  const streamingSink: DiskSink = {
    tier: "sw-stream",
    filename: streamFilename,
    mimeType: "video/mp4",
    supportsRandomAccess: false,
    get bytesWritten() {
      return streamedBytes;
    },
    async write(chunk) {
      if (closed || !chunk.byteLength) return;
      streamedBytes += chunk.byteLength;
      if (streamedBytes > MAX_BYTES) {
        throw new Error("Episode exceeded maximum streaming size.");
      }
      await writeWithBackpressure(chunk);
    },
    async writeAt(_offset, chunk) {
      await this.write(chunk);
    },
    async finalize() {
      return {
        tier: "sw-stream",
        filename: streamFilename,
        bytes: streamedBytes,
        savedToDisk: true,
        blob: null,
        cleanup: async () => undefined,
      };
    },
    async abort() {
      closed = true;
    },
  };

  const streamMode = url.searchParams.get("stream") === "1";
  let built;
  try {
    built = await saveEpisode({
      // The playlist is already resolved by the sheet's probe; the embed is
      // only consulted when that is missing, which cannot happen here.
      embedUrl: "",
      mediaUrl: playlist.toString(),
      basename: stem,
      range,
      subtitleUrl: subtitle?.toString() ?? null,
      // The pool may grow to 12 but only while the measurement says the
      // extra requests are buying bytes; a slow upstream keeps fewer.
      maxConcurrency: SEGMENTS_IN_FLIGHT,
      maxBytes: MAX_BYTES,
      onlyMp4: true,
      diskSink: streamMode && typeof res.write === "function" ? streamingSink : undefined,
      signal: clientAbort.signal,
      fetchImpl: serverFetch,
    });
  } catch (problem) {
    if (headersCommitted) {
      if (!closed) res.destroy(problem instanceof Error ? problem : undefined);
      return;
    }
    if (clientAbort.signal.aborted) return;
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(`Could not build the episode: ${problem instanceof Error ? problem.message : "unknown"}`);
    return;
  }

  if (headersCommitted) {
    if (!closed) res.end();
    return;
  }

  const file = built.files[0];

  res.statusCode = 200;
  res.setHeader("content-type", file.blob.type || "video/mp4");
  // `Blob.size` is known without reading a byte: no second full copy of the
  // episode is needed just to state how big it is.
  res.setHeader("content-length", String(file.blob.size));
  res.setHeader("content-disposition", disposition(file.name));
  // A download, not something to cache and re-serve.
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-episode-container", built.container);
  res.setHeader("x-episode-height", built.height === null ? "unknown" : String(built.height));

  try {
    // `Blob.stream()` hands out the bytes as they are, without materialising
    // the file a second time in the function's heap.
    const reader = file.blob.stream().getReader();
    let pending: Uint8Array[] = [];
    let pendingBytes = 0;

    const write = (chunk: Uint8Array): Promise<void> =>
      new Promise((resolve, reject) => {
        if (closed) {
          resolve();
          return;
        }
        // Honour backpressure: `res.write` returning false means the socket
        // buffer is full, and ignoring that is how a slow phone gets its file
        // piled up in memory instead of drip-fed.
        if (res.write(chunk)) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error("The client stopped reading."));
        }, DRAIN_TIMEOUT_MS);
        if (typeof timer === "object" && typeof (timer as NodeJS.Timeout).unref === "function") {
          (timer as NodeJS.Timeout).unref();
        }
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onClose = () => {
          cleanup();
          resolve();
        };
        const cleanup = () => {
          clearTimeout(timer);
          res.off("drain", onDrain);
          res.off("close", onClose);
        };
        res.on("drain", onDrain);
        res.on("close", onClose);
      });

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      pending.push(value);
      pendingBytes += value.byteLength;
      if (pendingBytes >= WRITE_CHUNK) {
        await write(pending.length === 1 ? pending[0] : Buffer.concat(pending));
        pending = [];
        pendingBytes = 0;
      }
      if (closed) break;
    }
    if (pendingBytes && !closed) await write(Buffer.concat(pending));
  } catch (problem) {
    // Headers are already sent, so the only honest signal left is a truncated
    // body — but the loop must stop, and the socket must be released.
    if (!closed) res.destroy(problem instanceof Error ? problem : undefined);
    return;
  }

  if (closed) {
    res.destroy();
    return;
  }
  res.end();
}
