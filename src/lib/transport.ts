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

import { apiUrl, isCrossOriginApi } from "./apiOrigin.js";

export type Via = "direct" | "proxy";

export interface Attempt {
  url: string;
  via: Via;
  status: number | null;
  ok: boolean;
  error?: string;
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
}

export function createTransport(options: TransportOptions = {}): Transport {
  const inner = options.fetchImpl ?? fetch;
  const log: Attempt[] = [];
  const useProxy = options.proxy !== false;
  /* Hosts that already refused a direct read. A player's CDN either allows
     this origin or it does not, so once one segment has been refused, sending
     every later segment on a doomed request first would double the number of
     round trips in the whole download. */
  const relayOnly = new Set<string>();

  const hostOf = (url: string): string | null => {
    try {
      return new URL(url).host;
    } catch {
      return null;
    }
  };

  /** One attempt through this site's own hop; null when it did not deliver. */
  const relay = async (
    url: string,
    signal: AbortSignal | undefined,
    log: Attempt[]
  ): Promise<Response | null> => {
    const proxyUrl = apiUrl(PROXY_PATH);
    const target = `${proxyUrl}?u=${encodeURIComponent(url)}`;
    const credentials: RequestCredentials = isCrossOriginApi() ? "omit" : "same-origin";
    let response: Response;
    try {
      // Same-origin cookies travel with it on web deployments; cross-origin
      // Capacitor Android requests omit cookies so CORS succeeds cleanly.
      response = await inner(target, { signal, method: "GET", credentials });
    } catch (error) {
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
    });
    return null;
  };

  /** Why a relay call never produced a response: sign-in redirect, missing, or down. */
  const diagnoseRelay = async (fetcher: typeof fetch): Promise<string> => {
    try {
      const credentials: RequestCredentials = isCrossOriginApi() ? "omit" : "same-origin";
      const probe = await fetcher(`${apiUrl(PROXY_PATH)}?probe=1`, {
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
    let lastError = "";
    const host = hostOf(url);
    const relayFirst =
      useProxy &&
      method === "GET" &&
      (options.preferProxy?.(url) === true || (host !== null && relayOnly.has(host)));

    let relayTried = false;
    if (relayFirst) {
      relayTried = true;
      const relayedFirst = await relay(url, signal, log);
      if (relayedFirst) return relayedFirst;
      lastError = "relay failed";
    }

    try {
      const direct = await inner(input, { ...init, signal });
      log.push({ url: shortUrl(url), via: "direct", status: direct.status, ok: direct.ok });
      if (direct.ok) return direct;
      if (host && (direct.status === 401 || direct.status === 403)) {
        relayOnly.add(host);
      }
      lastError = `HTTP ${direct.status}`;
    } catch (error) {
      log.push({ url: shortUrl(url), via: "direct", status: null, ok: false, error: describe(error) });
      lastError = describe(error);
      // A thrown request is a CORS/network refusal: this origin will not get
      // this host directly, so stop asking.
      if (host) relayOnly.add(host);
    }

    // Only idempotent reads may be relayed; a proxy is not a general tunnel.
    if (!useProxy || method !== "GET") {
      throw new Error(`Could not read the stream (${lastError}).`);
    }

    if (!relayTried) {
      const relayed = await relay(url, signal, log);
      if (relayed) return relayed;
    }

    const relayAttempt = log.filter((entry) => entry.via === "proxy").at(-1);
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
    throw new Error(
      `Could not read the stream (${lastError}${relayProblem ? `; relay: ${relayProblem}` : ""}).`
    );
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

  const latest = relayFailures.at(-1)!;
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
