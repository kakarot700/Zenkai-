// ─────────────────────────────────────────────────────────────
//  Saving an episode to the device, from the player's own stream.
//
//  No download site is involved: the player publishes its HLS playlist
//  with CORS open (see megaplay.ts), and the segments are ordinary files.
//  We fetch the ones we need, restate them as MP4, and hand the result
//  back as files the caller saves from a tap.
// ─────────────────────────────────────────────────────────────

import { resolveStream } from "./megaplay.js";
import {
  isMaster,
  parseMaster,
  parseMedia,
  pickVariant,
  sequenceIv,
  sliceSegments,
  totalDuration,
  variantAtHeight,
  type Segment,
  type Variant,
} from "./hls.js";
import { shiftVtt } from "./subtitles.js";
import { createFastMp4Sink, tsToMp4 } from "./remux.js";
import { fmp4ToProgressiveMp4 } from "./progressive.js";
import { retryDelay } from "./network.js";
import { AdaptivePoolTuner } from "./downloadSpeed.js";

export type EpisodeStage = "resolving" | "preparing" | "downloading" | "saving";

/** How far along the download is, beyond the percentage. */
export interface EpisodeProgressInfo {
  /** segments fetched so far */
  done: number;
  /** segments in the window */
  total: number;
  /** bytes received so far */
  bytes: number;
}

export interface TimeRange {
  /** seconds from the start of the episode */
  start: number;
  end: number;
}

export interface QualityOption {
  /** pixels tall, or null for a rendition the master only measures in bitrate */
  height: number | null;
  label: string;
  /** the media playlist to download for this rendition */
  url: string;
  /** declared bitrate, for an honest size estimate before downloading */
  bandwidth: number;
}

/** How many segment requests may be in flight at once. */
export const SEGMENT_CONCURRENCY = 20;

/** How far the pool may grow when the measurement says more parallelism pays. */
export const SEGMENT_CEILING = 48;

/** One flaky request should cost one segment, not the whole episode. */
export const SEGMENT_ATTEMPTS = 3;

/**
 * Pure adaptive delay before firing a hedged backup request for a slow straggler
 * segment. Tightens in the final 20% of segments so the classic "stuck at 95%"
 * tail stall disappears.
 */
export function computeHedgeDelayMs(medianMs: number, remainingRatio: number): number {
  const base = Number.isFinite(medianMs) && medianMs > 0 ? medianMs : 750;
  const multiplier = remainingRatio <= 0.2 ? 1.65 : 2.25;
  return Math.round(Math.max(1_200, Math.min(4_800, base * multiplier)));
}

/** Decide whether a segment in flight has exceeded its straggler hedge budget. */
export function shouldHedgeSegment(
  elapsedMs: number,
  medianMs: number,
  remainingRatio: number
): boolean {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return false;
  return elapsedMs >= computeHedgeDelayMs(medianMs, remainingRatio);
}

export interface EpisodeSaveOptions {
  embedUrl: string;
  /** file name without extension; the container is decided after remuxing */
  basename: string;
  /** cap the rendition so a phone download stays reasonable */
  maxHeight?: number;
  /** save exactly this rendition, as picked in the sheet */
  height?: number | null;
  /**
   * A media playlist already resolved by the sheet's probe. Skips the player
   * round trips (embed page, source payload, master) at the start of a save.
   */
  mediaUrl?: string | null;
  /**
   * An already-resolved master playlist URL (e.g. from the active player or
   * `/api/source`), skipping embed page extraction even before media probe finishes.
   */
  directPlaylist?: string | null;
  /** segment requests in flight at once; the network is the slow part */
  concurrency?: number;
  /** floor so momentary jitter never crushes speed down to 2 workers */
  minConcurrency?: number;
  /** the most the pool may grow to on a connection that rewards it */
  maxConcurrency?: number;
  /** let the pool follow the measured goodput; off when concurrency is pinned */
  adaptive?: boolean;
  /** refuse to assemble more than this many bytes (server memory is finite) */
  maxBytes?: number;
  /** download only this window, in seconds */
  range?: TimeRange | null;
  /** subtitle file to keep next to the video */
  subtitleUrl?: string | null;
  /** key pairs for the player's own payload, when a caller has its own */
  keys?: { key: string; iv: string }[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onProgress?: (
    percent: number | null,
    stage: EpisodeStage,
    info?: EpisodeProgressInfo
  ) => void;
  /** skip MP4 remuxing for instant zero-wait MPEG-TS saving */
  fastTs?: boolean;
  /** strictly require a valid playable MP4 output (never silently fall back to .ts) */
  onlyMp4?: boolean;
  /** enable hedged straggler racing for slow tail segments (default true) */
  hedgeStragglers?: boolean;
  /** injectable for tests */
  remux?: (chunks: ArrayBuffer[]) => Uint8Array | null | Promise<Uint8Array | null>;
}

export interface EpisodeFile {
  name: string;
  blob: Blob;
}

export interface EpisodeSaveResult {
  files: EpisodeFile[];
  bytes: number;
  segments: number;
  /** mp4 when the transmux worked, ts when it did not */
  container: "mp4" | "ts";
  /** where the saved video starts, in the original episode */
  start: number;
  /** true when only part of the episode was saved */
  truncated: boolean;
  /** the rendition that was saved, when the master named one */
  height: number | null;
}

const NO_STREAM =
  "This player won't hand over its stream to the app, so there is nothing to save from here.";

/** Waits, but wakes up immediately if the download is cancelled. */
const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });

async function decryptSegment(
  data: ArrayBuffer,
  keyBytes: ArrayBuffer,
  iv: Uint8Array<ArrayBuffer>
): Promise<ArrayBuffer> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("This browser cannot decrypt the segments.");
  const key = await subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
  return subtle.decrypt({ name: "AES-CBC", iv }, key, data);
}

const withSuffix = (basename: string, suffix: string, extension: string): string =>
  `${basename}${suffix}.${extension}`;

/**
 * One sub-range of a file the playlist addresses in pieces (`EXT-X-BYTERANGE`).
 * The server's 206 is used when it arrives; a host that ignores `Range` and
 * answers 200 is narrowed here instead, so the bytes are the right ones either
 * way. Cutting from the whole body is the only way to stay correct on hosts
 * that do not implement ranges at all.
 */
async function readRange(
  fetcher: (url: string, init?: RequestInit) => Promise<Response>,
  url: string,
  length: number,
  offset: number
): Promise<ArrayBuffer> {
  // `fragment` is the standard `Range` unit (sec-fetch-dest), and `bytes` is
  // what every HLS packager means. Asking for it keeps a shared file from
  // being pulled down whole once per sub-range.
  const response = await fetcher(url, { headers: { range: `bytes=${offset}-${offset + length - 1}` } });
  if (response.status === 206) return response.arrayBuffer();
  const body = await response.arrayBuffer();
  if (offset + length <= body.byteLength) return body.slice(offset, offset + length);
  // The host refused the range *and* did not give us the whole file: there is
  // no honest slice to take, so say so rather than save the wrong bytes.
  throw new Error("That source would not hand over part of its file.");
}

export interface MediaOptions {
  maxHeight?: number;
  height?: number | null;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

const variantFor = (variants: Variant[], options: MediaOptions): Variant | null =>
  options.height ? variantAtHeight(variants, options.height) : pickVariant(variants, options.maxHeight ?? 720);

const qualityLabel = (variant: Variant): string =>
  variant.height ? `${variant.height}p` : `${Math.round(variant.bandwidth / 1000)} kbps`;

/**
 * Resolve playlist-relative references against the URL that authored them.
 * The media relay returns raw playlists by default; only `pl=1` asks it to
 * rewrite links for the native player. A raw relayed response therefore needs
 * its upstream `u` URL as the base, not the app's `/api/media` URL.
 */
function playlistBase(response: Response, requestedUrl: string): string {
  const delivered = response.url || requestedUrl;
  try {
    const url = new URL(delivered, requestedUrl);
    if (url.pathname === "/api/media") {
      if (url.searchParams.get("pl") === "1") return url.href;
      const upstream = url.searchParams.get("u");
      if (upstream) return upstream;
    }
    return url.href;
  } catch {
    return delivered || requestedUrl;
  }
}

/**
 * The media playlist behind a player: the source it publishes, narrowed to a
 * rendition when it hands over a master. Shared by the download and by the
 * sheet's timeline, so both see the same segments.
 */
export async function loadMedia(
  playlistUrl: string,
  options: MediaOptions = {}
): Promise<{ url: string; text: string; height: number | null }> {
  const fetcher = options.fetchImpl ?? fetch;
  const read = async (url: string) => {
    const response = await fetcher(url, {
      signal: options.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw new Error(NO_STREAM);
    return response;
  };

  let url = playlistUrl;
  let response = await read(url);
  let text = await response.text();
  url = playlistBase(response, url);
  let height: number | null = null;
  if (isMaster(text)) {
    const variant = variantFor(parseMaster(text, url), options);
    if (!variant) throw new Error("The stream lists no playable quality.");
    url = variant.url;
    height = variant.height;
    response = await read(url);
    text = await response.text();
    url = playlistBase(response, url);
  }
  return { url, text, height };
}

export interface EpisodeProbe {
  /** seconds, when the player says */
  duration: number | null;
  /** every rendition the player offers, best first */
  qualities: QualityOption[];
  /** the playlist "Auto" would save, and the height it is */
  autoUrl: string | null;
  autoHeight: number | null;
}

/**
 * What the player is willing to hand over, without downloading an episode:
 * its renditions (for the quality select) and how long it runs (for the clip
 * timeline). The playlist is already resolved by the caller, so this is one
 * read of the master and at most one of a rendition.
 */
export async function probeMedia(
  playlistUrl: string,
  options: MediaOptions = {}
): Promise<EpisodeProbe> {
  const empty: EpisodeProbe = { duration: null, qualities: [], autoUrl: null, autoHeight: null };
  try {
    const fetcher = options.fetchImpl ?? fetch;
    const read = async (url: string) => {
      const response = await fetcher(url, {
        signal: options.signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok) throw new Error(NO_STREAM);
      return response;
    };

    const masterResponse = await read(playlistUrl);
    let text = await masterResponse.text();
    const masterUrl = playlistBase(masterResponse, playlistUrl);
    if (!isMaster(text)) {
      return {
        duration: totalDuration(text) || null,
        qualities: [],
        autoUrl: masterUrl,
        autoHeight: null,
      };
    }

    const variants = parseMaster(text, masterUrl);
    // One entry per height: the master often lists several encodes of the same
    // resolution, and two identical "720p" rows would be a puzzle, not a choice.
    const seen = new Set<string>();
    const qualities: QualityOption[] = [];
    for (const variant of variants) {
      const label = qualityLabel(variant);
      if (seen.has(label)) continue;
      seen.add(label);
      qualities.push({
        height: variant.height,
        label,
        url: variant.url,
        bandwidth: variant.bandwidth,
      });
    }

    const variant = variantFor(variants, options);
    if (!variant) return { duration: null, qualities, autoUrl: null, autoHeight: null };
    const mediaResponse = await read(variant.url);
    text = await mediaResponse.text();
    return {
      duration: totalDuration(text) || null,
      qualities,
      autoUrl: playlistBase(mediaResponse, variant.url),
      autoHeight: variant.height,
    };
  } catch {
    return empty;
  }
}

export async function saveEpisode(options: EpisodeSaveOptions): Promise<EpisodeSaveResult> {
  const fetcher = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const report = options.onProgress ?? (() => undefined);
  const remux = options.remux ?? tsToMp4;
  const read = async (url: string, init?: RequestInit) => {
    const response = await fetcher(url, {
      ...init,
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw new Error(NO_STREAM);
    return response;
  };

  // The sheet probes the player as it opens, so most saves already know which
  // media playlist to read. Re-resolving here would cost the embed page, the
  // source payload (usually through the relay) and the master again — a few
  // seconds of round trips before the first byte, which is exactly the waiting
  // the progress bar shows as "Preparing quality…".
  let playlistUrl: string;
  let playlist: string;
  let height: number | null = options.height ?? null;

  if (options.mediaUrl) {
    report(null, "preparing");
    playlistUrl = options.mediaUrl;
    playlist = await (await read(playlistUrl)).text();
  } else if (options.directPlaylist) {
    report(null, "preparing");
    const loaded = await loadMedia(options.directPlaylist, {
      maxHeight: options.maxHeight,
      height: options.height,
      signal,
      fetchImpl: fetcher,
    });
    playlistUrl = loaded.url;
    playlist = loaded.text;
    height = loaded.height;
  } else {
    report(null, "resolving");
    const resolved = await resolveStream(options.embedUrl, {
      fetchImpl: fetcher,
      signal,
      keys: options.keys,
    });
    if (!resolved) throw new Error(NO_STREAM);

    report(null, "preparing");
    const loaded = await loadMedia(resolved.playlist, {
      maxHeight: options.maxHeight,
      height: options.height,
      signal,
      fetchImpl: fetcher,
    });
    playlistUrl = loaded.url;
    playlist = loaded.text;
    height = loaded.height;
  }

  const media = parseMedia(playlist, playlistUrl);
  if (!media.segments.length) throw new Error("The stream has no segments to save.");

  const wanted = options.range
    ? sliceSegments(media.segments, options.range.start, options.range.end)
    : sliceSegments(media.segments);
  if (!wanted.segments.length) {
    throw new Error("That time range is outside the episode.");
  }
  if (options.range && wanted.spliced) {
    // Two sides of an ad break or a splice disagree about time. Cutting across
    // it produces a file whose audio drifts away from its picture; a clip that
    // starts inside one piece is fine, so the message says which to pick.
    throw new Error(
      "That part of the episode contains a break in its timeline, so a clip cut there would drift. Pick a window on one side of it, or download the whole episode."
    );
  }

  const alreadyMp4 = Boolean(media.init);
  const total = wanted.segments.length;
  const chunks: ArrayBuffer[] = new Array(total + (alreadyMp4 ? 1 : 0));
  const offset = media.init ? 1 : 0;
  // One key fetch per URI, however many segments need it and however many are
  // in flight at the same time.
  const keys = new Map<string, Promise<ArrayBuffer>>();
  const keyFor = (uri: string): Promise<ArrayBuffer> => {
    let pending = keys.get(uri);
    if (!pending) {
      // A rejected key fetch must not poison later retries.
      pending = read(uri)
        .then((response) => response.arrayBuffer())
        .catch((problem: unknown) => {
          keys.delete(uri);
          throw problem;
        });
      keys.set(uri, pending);
    }
    return pending;
  };

  let received = 0;
  let done = 0;
  let failure: unknown = null;

  if (media.init) {
    const init = await read(media.init);
    chunks[0] = await init.arrayBuffer();
  }

  /* The transmux starts as soon as the first segment lands and is fed the
     rest in order, so it runs alongside the network instead of after it.
     `fastTs` skips remuxing completely for instant save. Tests that inject
     their own `remux` keep the batch path. */
  const skipRemux = Boolean(options.fastTs) && !options.onlyMp4;
  const sink = alreadyMp4 || skipRemux || options.remux ? null : await createFastMp4Sink();
  let fed = 0;
  let sinkFedCount = 0;
  const feed = () => {
    if (!sink) return;
    while (chunks[offset + fed]) {
      sink.push(chunks[offset + fed] as ArrayBuffer);
      sinkFedCount += 1;
      // Release consumed raw TS buffers only once mux.js has confirmed a valid
      // init segment so mobile RAM stays flat without risking unrecoverable loss.
      if (sinkFedCount > 2 && sink.hasInit()) {
        chunks[offset + fed] = undefined as unknown as ArrayBuffer;
      }
      fed += 1;
    }
  };

  /* Rolling segment latency window (up to last 24 completions) for adaptive
     tail-segment straggler hedging. */
  const latencySamples: number[] = [];
  const recordLatency = (ms: number) => {
    latencySamples.push(ms);
    if (latencySamples.length > 24) latencySamples.shift();
  };
  const medianLatencyMs = (): number => {
    if (latencySamples.length < 4) return 0;
    const sorted = [...latencySamples].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };

  const readWithSignal = async (
    url: string,
    localSignal: AbortSignal,
    init?: RequestInit
  ): Promise<Response> => {
    const response = await fetcher(url, {
      ...init,
      signal: localSignal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw new Error(NO_STREAM);
    return response;
  };

  const readOnce = async (segment: Segment, localSignal: AbortSignal): Promise<ArrayBuffer> => {
    const scopedRead = (url: string, init?: RequestInit) => readWithSignal(url, localSignal, init);
    let data = segment.range
      ? await readRange(scopedRead, segment.url, segment.range.length, segment.range.offset)
      : await (await scopedRead(segment.url)).arrayBuffer();
    if (segment.key && segment.key.method === "AES-128") {
      data = await decryptSegment(
        data,
        await keyFor(segment.key.uri),
        segment.key.iv ?? sequenceIv(segment.sequence)
      );
    }
    return data;
  };

  /* Segments are independent files: the playlist decides the order, not the
     network. Hedged racing fires a second request only if a segment stalls
     far past the rolling median, eliminating slow-tail hangs. */
  const enableHedge = options.hedgeStragglers !== false && !options.fetchImpl;
  const fetchSegment = async (segment: Segment, remainingRatio: number): Promise<ArrayBuffer> => {
    for (let attempt = 1; ; attempt += 1) {
      const started = Date.now();
      try {
        const median = medianLatencyMs();
        const canHedge = enableHedge && attempt === 1 && median > 0;
        let data: ArrayBuffer;
        if (!canHedge) {
          const singleController = new AbortController();
          const onParentAbort = () => singleController.abort();
          signal?.addEventListener("abort", onParentAbort, { once: true });
          try {
            data = await readOnce(segment, singleController.signal);
          } finally {
            signal?.removeEventListener("abort", onParentAbort);
          }
        } else {
          const hedgeMs = computeHedgeDelayMs(median, remainingRatio);
          const primaryCtrl = new AbortController();
          const hedgeCtrl = new AbortController();
          const onParentAbort = () => {
            primaryCtrl.abort();
            hedgeCtrl.abort();
          };
          signal?.addEventListener("abort", onParentAbort, { once: true });
          data = await new Promise<ArrayBuffer>((resolve, reject) => {
            let settled = false;
            let hedgeStarted = false;
            let failures = 0;
            let lastErr: unknown;

            const settleOk = (buf: ArrayBuffer) => {
              if (settled) return;
              settled = true;
              clearTimeout(hedgeTimer);
              primaryCtrl.abort();
              hedgeCtrl.abort();
              resolve(buf);
            };
            const settleErr = (err: unknown) => {
              if (settled) return;
              lastErr = err;
              failures += 1;
              if (!hedgeStarted || failures >= 2) {
                settled = true;
                clearTimeout(hedgeTimer);
                primaryCtrl.abort();
                hedgeCtrl.abort();
                reject(lastErr);
              }
            };

            const hedgeTimer = setTimeout(() => {
              if (settled || signal?.aborted) return;
              hedgeStarted = true;
              readOnce(segment, hedgeCtrl.signal).then(settleOk, settleErr);
            }, hedgeMs);

            readOnce(segment, primaryCtrl.signal).then(settleOk, settleErr);
          }).finally(() => {
            signal?.removeEventListener("abort", onParentAbort);
          });
        }
        recordLatency(Math.max(1, Date.now() - started));
        return data;
      } catch (problem) {
        if (signal?.aborted || attempt >= SEGMENT_ATTEMPTS) throw problem;
        await pause(retryDelay(attempt), signal);
      }
    }
  };

  /* How many requests this connection wants is a question only the network
     can answer: filling a fast pipe needs several, filling a congested one
     with several just queues them. So the pool starts at a sane number and
     then follows the measurement — see SpeedTuner. */
  const start = Math.max(1, Math.min(options.concurrency ?? SEGMENT_CONCURRENCY, total));
  const ceiling = Math.max(start, Math.min(options.maxConcurrency ?? SEGMENT_CEILING, total));
  const floor = Math.max(1, Math.min(options.minConcurrency ?? Math.max(4, Math.floor(start / 2)), start));
  const adaptive = options.adaptive ?? options.concurrency === undefined;
  const tuner =
    adaptive && ceiling > start
      ? new AdaptivePoolTuner({ start, min: floor, max: ceiling, step: 4 })
      : null;
  let active = 0;
  let next = 0;
  const queue: Promise<void>[] = [];

  const run = async (): Promise<void> => {
    try {
      while (!failure) {
        if (signal?.aborted) {
          failure = new DOMException("Download cancelled", "AbortError");
          return;
        }
        const index = next;
        if (index >= total) return;
        next += 1;
        const remainingRatio = (total - done) / total;
        let chunk: ArrayBuffer;
        try {
          chunk = await fetchSegment(wanted.segments[index], remainingRatio);
        } catch (problem) {
          failure ??= problem;
          return;
        }
        chunks[offset + index] = chunk;
        received += chunk.byteLength;
        if (options.maxBytes && received > options.maxBytes) {
          failure = new Error(
            `That episode is ${Math.round(received / 1024 / 1024)} MB, more than this server can build in one go. Pick a lower quality, or download a clip.`
          );
          return;
        }
        done += 1;
        feed();
        // Segment count is the only progress signal every playlist offers.
        report(Math.round((done / total) * 100), "downloading", { done, total, bytes: received });

        if (!tuner || failure) continue;
        const want = tuner.observe(chunk.byteLength, Date.now());
        if (want > active && active < ceiling && next < total) {
          spawn();
        } else if (want < active && active > 1) {
          // Hand the extra request back instead of holding the pipe open.
          return;
        }
      }
    } finally {
      active -= 1;
    }
  };

  const spawn = (): void => {
    active += 1;
    queue.push(run());
  };

  // Workers add workers mid-flight, so keep draining until none are left.
  for (let index = 0; index < start; index += 1) spawn();
  while (queue.length) await Promise.all(queue.splice(0));
  if (failure) throw failure;

  report(null, "saving", { done: total, total, bytes: received });

  // An fMP4 playlist (`EXT-X-MAP`) already hands over an init segment and
  // media fragments: joined, that *is* a fragmented MP4. Anything else is a
  // transport stream, which only plays everywhere after a transmux (unless
  // Ultra-Fast TS mode was explicitly chosen).
  feed();
  let remuxed = alreadyMp4 || skipRemux ? null : sink ? await sink.finish() : await remux(chunks);

  // An fMP4 playlist is a fragmented file already; rebuild it as an indexed
  // one so a phone's gallery states a duration and opens it.
  const remainingChunks = chunks.filter((c): c is ArrayBuffer => Boolean(c));
  if (!alreadyMp4 && !skipRemux && !remuxed && sink && remainingChunks.length === total) {
    // One clean batch retry when streaming transmux returned null (e.g. delayed keyframe)
    remuxed = await remux(remainingChunks);
  }
  const joined = alreadyMp4 ? new Uint8Array(await new Blob(remainingChunks).arrayBuffer()) : null;
  const indexed = joined ? fmp4ToProgressiveMp4(joined) ?? joined : null;

  if (options.onlyMp4 && !indexed && !remuxed) {
    throw new Error("This server's stream could not be converted to MP4 — trying another server.");
  }

  const container: "mp4" | "ts" = indexed || remuxed ? "mp4" : "ts";
  const suffix = options.range ? " - clip" : "";
  const video: EpisodeFile = {
    name: withSuffix(options.basename, suffix, container),
    blob: indexed
      ? new Blob([indexed as unknown as BlobPart], { type: "video/mp4" })
      : remuxed
        ? new Blob([remuxed as unknown as BlobPart], { type: "video/mp4" })
        : new Blob(remainingChunks, { type: "video/mp2t" }),
  };

  const files: EpisodeFile[] = [video];

  // Subtitles travel beside the video under the same basename, which is what
  // players look for when they auto-load a track.
  if (options.subtitleUrl) {
    try {
      const response = await read(options.subtitleUrl);
      const vtt = shiftVtt(await response.text(), options.range ? wanted.start : 0);
      if (vtt.trim()) {
        files.push({
          name: withSuffix(options.basename, suffix, "vtt"),
          blob: new Blob([vtt], { type: "text/vtt" }),
        });
      }
    } catch {
      /* a missing subtitle file must not lose the video */
    }
  }

  return {
    files,
    bytes: received,
    segments: wanted.segments.length,
    container,
    start: wanted.start,
    truncated: wanted.cut,
    height,
  };
}


/** Only the MegaPlay family publishes a readable source. */
export const canSaveEpisode = (embedUrl: string | null | undefined): boolean =>
  Boolean(embedUrl && /^https:\/\/(megaplay\.buzz|ani\.megaplay\.su)\//i.test(embedUrl));
