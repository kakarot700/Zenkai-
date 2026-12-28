// ─────────────────────────────────────────────────────────────
//  Getting bytes the browser may not be allowed to read.
//
//  A CDN that streams inside its player often refuses a third-party
//  fetch. Every request is therefore tried twice: straight from the
//  page, then through this site's own `/api/media` hop, which fetches
//  server-to-server where CORS does not apply.
//
//  Whatever happens is recorded, so a failure can be reported as "the
//  playlist answered 403 through both paths" instead of a shrug.
// ─────────────────────────────────────────────────────────────

import {
  isCrossOriginMediaRelay,
  mediaRelayApiUrl,
  resolveMediaRelayUrl,
} from "./apiOrigin.js";
import { BoundedTtlCache } from "./boundedCache.js";

export type Via = "direct" | "proxy";

export const MAX_CLIENT_RETRY_AFTER_MS = 15_000;

/** Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into bounded milliseconds. */
export function parseRetryAfterHeaderMs(
  raw: string | null | undefined,
  maxMs = MAX_CLIENT_RETRY_AFTER_MS,
  now = Date.now()
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    return Math.min(maxMs, seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxMs, Math.max(0, dateMs - now));
  }
  return null;
}

export class HttpStatusError extends Error {
  readonly status: number;
  readonly url: string;
  readonly via: Via;
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    status: number,
    url: string,
    via: Via,
    retryAfterMs: number | null = null
  ) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
    this.url = url;
    this.via = via;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Extract an HTTP status code from a thrown error if present. */
export function extractHttpStatus(err: unknown): number | null {
  if (err instanceof HttpStatusError) return err.status;
  if (err && typeof err === "object" && "status" in err) {
    const val = (err as { status?: unknown }).status;
    if (typeof val === "number" && Number.isFinite(val) && val >= 100 && val < 600) return val;
  }
  if (err instanceof Error) {
    const match = /\bHTTP\s+(\d{3})\b/i.exec(err.message);
    if (match) return Number(match[1]);
  }
  return null;
}

/** Extract a bounded Retry-After delay (in ms) from a thrown HttpStatusError if present. */
export function extractRetryAfterMs(err: unknown): number | null {
  if (err instanceof HttpStatusError) return err.retryAfterMs;
  if (err && typeof err === "object" && "retryAfterMs" in err) {
    const val = (err as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
  }
  return null;
}

const HOST_CAPABILITY_TTL_MS = 10 * 60_000;
const sharedHostCapabilityCache = new BoundedTtlCache<string, Via>(128, HOST_CAPABILITY_TTL_MS);

/** Clear the shared per-host direct/relay capability cache (used by tests). */
export function resetTransportHostCache(): void {
  sharedHostCapabilityCache.clear();
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

export interface Attempt {
  url: string;
  via: Via;
  status: number | null;
  ok: boolean;
  error?: string;
  retryAfterMs?: number | null;
}

export interface Transport {
  fetch: typeof fetch;
  /** every request, in order, for the "copy diagnostics" panel */
  log: Attempt[];
}

export const PROXY_PATH = "/api/media";

const describe = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const shortUrl = (url: string): string => url.replace(/^https?:\/\//, "").slice(0, 90);

export interface TransportOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** set false to test the direct path on its own */
  proxy?: boolean;
  /** URLs the page is known to be unable to read (AJAX/referer gates). */
  preferProxy?: (url: string) => boolean;
  /** Share learned direct-vs-relay host capability across transport instances (default: true for global fetch, false for injected test fetch). */
  shareHostCache?: boolean;
}

export function createTransport(options: TransportOptions = {}): Transport {
  const inner = options.fetchImpl ?? fetch;
  const log: Attempt[] = [];
  const useProxy = options.proxy !== false;
  const shareHostCache = options.shareHostCache ?? !options.fetchImpl;
  /* Hosts that already refused a direct read. A player's CDN either allows
     this origin or it does not, so once one segment has been refused, sending
     every later segment on a doomed request first would double the number of
     round trips in the whole download. */
  const relayOnly = new Set<string>();
  const directKnown = new Set<string>();
  const directTransientFailures = new Map<string, number>();

  const hostOf = (url: string): string | null => {
    try {
      return new URL(url).host;
    } catch {
      return null;
    }
  };

  const getCachedVia = (host: string | null): Via | undefined => {
    if (!host) return undefined;
    if (relayOnly.has(host)) return "proxy";
    if (directKnown.has(host)) return "direct";
    if (shareHostCache) return sharedHostCapabilityCache.get(host);
    return undefined;
  };

  const rememberHostVia = (host: string | null, via: Via): void => {
    if (!host) return;
    if (via === "proxy") {
      relayOnly.add(host);
      directKnown.delete(host);
    } else {
      directKnown.add(host);
      relayOnly.delete(host);
    }
    if (shareHostCache) {
      sharedHostCapabilityCache.set(host, via);
    }
  };

  /** Extract Range / If-Range headers so relay requests preserve byte-range reads. */
  const pickRangeHeaders = (headers?: HeadersInit): Record<string, string> | undefined => {
    if (!headers) return undefined;
    const out: Record<string, string> = {};
    if (headers instanceof Headers) {
      const range = headers.get("range");
      const ifRange = headers.get("if-range");
      if (range) out.range = range;
      if (ifRange) out["if-range"] = ifRange;
    } else if (Array.isArray(headers)) {
      for (const [k, v] of headers) {
        const lower = k.toLowerCase();
        if (lower === "range" || lower === "if-range") out[lower] = v;
      }
    } else {
      for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase();
        if ((lower === "range" || lower === "if-range") && typeof v === "string") out[lower] = v;
      }
    }
    return Object.keys(out).length ? out : undefined;
  };

  /** One attempt through this site's own hop; null when it did not deliver. */
  const relay = async (
    url: string,
    signal: AbortSignal | undefined,
    log: Attempt[],
    rangeHeaders?: Record<string, string>
  ): Promise<Response | null> => {
    const target = resolveMediaRelayUrl(url, { playlist: false });
    const credentials: RequestCredentials =
      isCrossOriginMediaRelay() || /^http:\/\/127\.0\.0\.1:/i.test(target) ? "omit" : "same-origin";
    let response: Response;
    try {
      // Same-origin cookies travel with it on web deployments; cross-origin
      // Capacitor Android requests omit cookies so CORS succeeds cleanly.
      response = await inner(target, {
        signal,
        method: "GET",
        credentials,
        ...(rangeHeaders ? { headers: rangeHeaders } : {}),
      });
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      log.push({
        url: shortUrl(url),
        via: "proxy",
        status: null,
        ok: false,
        error: `${describe(error)} [${target.slice(0, 60)}]${await diagnoseRelay(inner)}`,
      });
      return null;
    }

    // A static deployment answers unknown paths with the app's own HTML.
    if (response.ok && /text\/html/i.test(response.headers.get("content-type") ?? "")) {
      log.push({ url: shortUrl(url), via: "proxy", status: response.status, ok: false, error: "relay missing" });
      return null;
    }

    if (response.ok) {
      log.push({ url: shortUrl(url), via: "proxy", status: response.status, ok: true });
      return response;
    }

    const retryAfterMs =
      response.status === 429 || response.status === 503
        ? parseRetryAfterHeaderMs(response.headers.get("retry-after"))
        : null;

    // The relay explains itself in the body; keep the first line for the panel.
    let detail = "";
    try {
      const text = (await response.text()).trim().split("\n")[0];
      if (text) detail = text.slice(0, 120);
    } catch {
      /* body already consumed or empty */
    }
    log.push({
      url: shortUrl(url),
      via: "proxy",
      status: response.status,
      ok: false,
      ...(detail ? { error: detail } : {}),
      ...(retryAfterMs !== null ? { retryAfterMs } : {}),
    });
    return null;
  };

  /** Why a relay call never produced a response: sign-in redirect, missing, or down. */
  const diagnoseRelay = async (fetcher: typeof fetch): Promise<string> => {
    try {
      const credentials: RequestCredentials = isCrossOriginMediaRelay() ? "omit" : "same-origin";
      const probe = await fetcher(`${mediaRelayApiUrl(PROXY_PATH)}?probe=1`, {
        redirect: "manual",
        credentials,
      });
      if (probe.type === "opaqueredirect" || probe.status === 0) {
        return " · the relay redirected (sign-in protection?)";
      }
      if (probe.status === 404) return " · the relay is not deployed here";
      if (probe.status === 400) return " · the relay is deployed but unreachable here";
      return ` · relay probe HTTP ${probe.status}`;
    } catch {
      return " · the relay is not reachable from this page";
    }
  };

  const fetchThrough: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const signal = init?.signal ?? options.signal;
    const method = (init?.method ?? "GET").toUpperCase();
    const rangeHeaders = pickRangeHeaders(init?.headers);
    let lastError = "";
    let lastStatus: number | null = null;
    let lastVia: Via = "direct";
    let lastRetryAfterMs: number | null = null;
    const host = hostOf(url);
    const cachedVia = getCachedVia(host);
    const relayFirst =
      useProxy &&
      method === "GET" &&
      cachedVia !== "direct" &&
      (options.preferProxy?.(url) === true || cachedVia === "proxy");

    let relayTried = false;
    if (relayFirst) {
      relayTried = true;
      const relayedFirst = await relay(url, signal, log, rangeHeaders);
      if (relayedFirst) return relayedFirst;
      lastError = "relay failed";
      const lastProxy = log[log.length - 1];
      if (lastProxy && lastProxy.via === "proxy" && lastProxy.status !== null) {
        lastStatus = lastProxy.status;
        lastVia = "proxy";
        lastRetryAfterMs = lastProxy.retryAfterMs ?? null;
      }
    }

    try {
      const direct = await inner(input, { ...init, signal });
      const directRetryAfterMs =
        direct.status === 429 || direct.status === 503
          ? parseRetryAfterHeaderMs(direct.headers.get("retry-after"))
          : null;
      log.push({
        url: shortUrl(url),
        via: "direct",
        status: direct.status,
        ok: direct.ok,
        ...(directRetryAfterMs !== null ? { retryAfterMs: directRetryAfterMs } : {}),
      });
      if (direct.ok) {
        if (host) directTransientFailures.delete(host);
        rememberHostVia(host, "direct");
        return direct;
      }
      if (host && (direct.status === 401 || direct.status === 403)) {
        rememberHostVia(host, "proxy");
      }
      lastError = `HTTP ${direct.status}`;
      lastStatus = direct.status;
      lastVia = "direct";
      lastRetryAfterMs = directRetryAfterMs;
    } catch (error) {
      // Never poison the host cache or fall back to relay when the caller
      // cancelled this request (e.g., a losing straggler hedge abort).
      if (isAbortError(error, signal)) throw error;
      log.push({ url: shortUrl(url), via: "direct", status: null, ok: false, error: describe(error) });
      lastError = describe(error);
      // A thrown request on an unverified host is a CORS/network refusal, so
      // remember relayOnly immediately. On a host already proven direct-readable,
      // require 2 consecutive transient errors before demoting it to relayOnly
      // so a single mobile socket hiccup during Turbo bursts doesn't poison it.
      if (host && getCachedVia(host) === "direct") {
        const failures = (directTransientFailures.get(host) ?? 0) + 1;
        directTransientFailures.set(host, failures);
        if (failures >= 2) {
          directTransientFailures.delete(host);
          rememberHostVia(host, "proxy");
        }
      } else {
        rememberHostVia(host, "proxy");
      }
    }

    // Only idempotent reads may be relayed; a proxy is not a general tunnel.
    if (!useProxy || method !== "GET") {
      const msg = `Could not read the stream (${lastError}).`;
      if (lastStatus !== null) {
        throw new HttpStatusError(msg, lastStatus, url, lastVia, lastRetryAfterMs);
      }
      throw new Error(msg);
    }

    if (!relayTried) {
      const relayed = await relay(url, signal, log, rangeHeaders);
      if (relayed) return relayed;
    }

    const proxyAttempts = log.filter((entry) => entry.via === "proxy");
    const relayAttempt = proxyAttempts[proxyAttempts.length - 1];
    const relayProblem = relayAttempt
      ? [
          relayAttempt.status === null ? "" : `HTTP ${relayAttempt.status}`,
          relayAttempt.error ?? "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
    if (relayAttempt?.error === "relay missing") {
      throw new Error(
        "The relay for this site isn't deployed, so the player's file can't be fetched from the browser."
      );
    }
    const finalMsg = `Could not read the stream (${lastError}${relayProblem ? `; relay: ${relayProblem}` : ""}).`;
    const finalStatus = relayAttempt?.status ?? lastStatus;
    const finalRetryAfterMs = relayAttempt?.retryAfterMs ?? lastRetryAfterMs;
    if (finalStatus !== null) {
      throw new HttpStatusError(
        finalMsg,
        finalStatus,
        url,
        relayAttempt?.status !== undefined && relayAttempt.status !== null ? "proxy" : lastVia,
        finalRetryAfterMs
      );
    }
    throw new Error(finalMsg);
  };

  return { fetch: fetchThrough, log };
}

/** A compact, pasteable report for the sheet's diagnostics panel. */
export function describeAttempts(log: Attempt[]): string[] {
  return log.map((attempt) => {
    // Keep the relay's own explanation: "HTTP 403 · Upstream refused" is the
    // difference between a broken deploy and a host that says no.
    const parts =
      attempt.status === null
        ? [attempt.error ?? "failed"]
        : [`HTTP ${attempt.status}`, ...(attempt.error ? [attempt.error] : [])];
    const via = attempt.via === "proxy" ? "via site" : "direct";
    return `${via} · ${parts.join(" · ")} · ${attempt.url}`;
  });
}

/** Explain a failed MegaPlay source lookup without blaming the player for a site error. */
export function sourceFailureMessage(log: readonly Attempt[]): string | null {
  const sourceRequests = log.filter((attempt) =>
    /\/(?:videojs\/)?stream\/getSources(?:[?#]|$)/i.test(attempt.url)
  );
  // A readable source response means a later error belongs to parsing/decryption,
  // not to the relay that happened to fail on an earlier attempt.
  if (!sourceRequests.length || sourceRequests.some((attempt) => attempt.ok)) return null;

  const relayFailures = sourceRequests.filter((attempt) => attempt.via === "proxy" && !attempt.ok);
  if (!relayFailures.length) return null;

  const internal = relayFailures.find(
    (attempt) =>
      attempt.status === 500 && /server error has occurred/i.test(attempt.error ?? "")
  );
  if (internal) {
    return "The site's media relay returned an internal error (HTTP 500). The episode page loaded, but the player's source endpoint could not be read by the relay. Retry later or choose another server.";
  }

  const latest = relayFailures[relayFailures.length - 1];
  const detail = latest.error ?? "";
  if (detail === "relay missing") {
    return "This deployment is missing its media relay, so it cannot read the player's source. Try another deployment or stream server.";
  }
  if (latest.status === 429) {
    return "The site's media relay is rate-limiting requests. Wait a minute, then try the download again.";
  }
  if (/^Upstream refused \((\d+)/i.test(detail)) {
    const status = detail.match(/^Upstream refused \((\d+)/i)?.[1];
    return `The player refused its source request (HTTP ${status ?? latest.status ?? "unknown"}). Try another stream server or episode.`;
  }
  if (latest.status === 415 || /Upstream returned a page/i.test(detail)) {
    return "The player returned an error page instead of a source. Try another stream server or episode.";
  }
  if (latest.status === 502) {
    return "The site's media relay could not complete the player's source request (HTTP 502). Retry; if it continues, try another stream server.";
  }
  if (latest.status !== null && latest.status >= 500) {
    return `The site's media relay returned HTTP ${latest.status}. Retry later or choose another stream server.`;
  }
  if (latest.status === 400 && /host is not reachable/i.test(detail)) {
    return "The site's relay could not resolve or approve the player's host. Retry later or choose another stream server.";
  }
  return null;
}
