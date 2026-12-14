// ─────────────────────────────────────────────────────────────
//  Shared Edge Utilities for Cloudflare Pages Functions (/functions/api/*)
//
//  Pure Web Fetch runtime — zero Node `IncomingMessage` assumptions, strict
//  SSRF protection (HTTPS-only, private/loopback/metadata IPv4/IPv6 block,
//  manual hop-by-hop redirect validation), and same-origin CORS enforcement.
// ─────────────────────────────────────────────────────────────

export interface EdgeEnv {
  ALLOWED_RELAY_ORIGINS?: string;
}

export interface EdgeContext {
  request: Request;
  env: EdgeEnv;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export const EDGE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BLOCKED_HOSTNAME =
  /^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata\.google\.internal|0\.0\.0\.0)$/i;

/** Check whether a literal IPv4/IPv6 string points to loopback, LAN, or metadata ranges. */
export function isPrivateIpLiteral(raw: string): boolean {
  const bare = raw.replace(/^\[|\]$/g, "").toLowerCase();
  const ipv4 = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b, c, d] = ipv4.slice(1).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  // IPv6 literal
  if (bare.includes(":")) {
    const mappedDotted = bare.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedDotted) return isPrivateIpLiteral(mappedDotted[1]);
    const mappedHex = bare.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateIpLiteral(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    return (
      bare === "::" ||
      bare === "::1" ||
      bare.startsWith("::") ||
      bare.startsWith("fc") ||
      bare.startsWith("fd") ||
      bare.startsWith("fe80") ||
      bare.startsWith("ff")
    );
  }
  return false;
}

/** Strict URL validator for outbound fetches on Cloudflare Edge. */
export function edgeTargetUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || !raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (!host || BLOCKED_HOSTNAME.test(host)) return null;
  // Block DNS-rebinding helper domains like *.127.0.0.1.nip.io
  if (/(?:^|\.)(127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+)\./.test(host)) {
    return null;
  }
  const bare = host.replace(/^\[|\]$/g, "");
  if (isPrivateIpLiteral(bare)) return null;
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(bare) || bare.includes(":");
  if (!isIp && !host.includes(".")) return null;
  return url;
}

export const EDGE_CAPACITOR_ORIGINS = new Set([
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
]);

export function edgeCorsFor(request: Request, env?: EdgeEnv): string {
  const origin = (request.headers.get("origin") ?? "").replace(/\/$/, "");
  if (!origin) return "*";
  if (EDGE_CAPACITOR_ORIGINS.has(origin)) return origin;
  const allowlist = (env?.ALLOWED_RELAY_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
  if (allowlist.includes(origin)) return origin;
  try {
    const reqOrigin = new URL(request.url).origin;
    if (origin === reqOrigin) return origin;
  } catch {
    // fall through
  }
  return "null";
}

export function edgeBaseHeaders(request: Request, env?: EdgeEnv): Headers {
  const cors = edgeCorsFor(request, env);
  const headers = new Headers({
    "access-control-allow-origin": cors,
    "access-control-expose-headers": "Content-Length, Content-Range, Content-Disposition, Content-Type",
    "x-content-type-options": "nosniff",
  });
  if (cors !== "*") headers.set("vary", "origin");
  return headers;
}

export function edgePreflight(
  request: Request,
  env?: EdgeEnv,
  methods = "GET, HEAD, OPTIONS"
): Response {
  const headers = edgeBaseHeaders(request, env);
  headers.set("access-control-allow-methods", methods);
  headers.set("access-control-allow-headers", "Range, Accept, Content-Type");
  headers.set("access-control-max-age", "86400");
  return new Response(null, { status: 204, headers });
}

export function edgeRefererFor(target: URL): string {
  if (/(^|\.)(megaplay|megavid)\.(buzz|su|xyz|com)$/i.test(target.hostname)) return target.origin + "/";
  if (/(^|\.)megavid\.se$/i.test(target.hostname)) return "https://megavid.buzz/";
  if (/(^|\.)(zokoanime\.video|dramahot\.top|drama1\.cfd)$/i.test(target.hostname)) {
    return "https://zokoanime.video/";
  }
  if (/(^|\.)xxiku\.com$/i.test(target.hostname)) return "https://player.xxiku.com/";
  if (/(^|\.)(kuroko\.cc|sssrr\.org)$/i.test(target.hostname)) return "https://kuroko.cc/";
  if (/(^|\.)vidhawk\.buzz$/i.test(target.hostname)) return "https://vidhawk.buzz/";
  if (/(^|\.)tryembed\.us\.cc$/i.test(target.hostname)) return "https://tryembed.us.cc/";
  if (/(^|\.)babastream\.top$/i.test(target.hostname)) return "https://babastream.top/";
  if (/(^|\.)aniembed\.se$/i.test(target.hostname)) return "https://aniembed.se/";
  if (/(^|\.)vidnest\.fun$/i.test(target.hostname)) return "https://vidnest.fun/";
  if (/(^|\.)vidy\.st$/i.test(target.hostname)) return "https://www.vidy.st/";
  if (/(^|\.)mysubsplay\.com$/i.test(target.hostname)) return "https://megaplay.buzz/";
  return "https://megaplay.buzz/";
}

export function edgeUpstreamHeaders(target: URL): Record<string, string> {
  const referer = edgeRefererFor(target);
  return {
    "user-agent": EDGE_UA,
    referer,
    origin: new URL(referer).origin,
    "x-requested-with": "XMLHttpRequest",
    accept: "*/*",
  };
}

export function edgePlainHeaders(): Record<string, string> {
  return {
    "user-agent": EDGE_UA,
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
  };
}

const MAX_REDIRECTS = 5;

async function fetchRedirectSafe(
  target: URL,
  init: { method?: string; headers: Record<string, string>; signal?: AbortSignal | null }
): Promise<Response> {
  let current: URL | null = target;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!current || !edgeTargetUrl(current.toString())) {
      throw new Error("A redirect left safe public https targets.");
    }
    const response: Response = await fetch(current.toString(), {
      method: init.method ?? "GET",
      redirect: "manual",
      headers: init.headers,
      signal: init.signal ?? undefined,
    });
    if (response.status < 300 || response.status >= 400) return response;
    const location: string | null = response.headers.get("location");
    if (!location) return response;
    await response.body?.cancel().catch(() => undefined);
    try {
      current = new URL(location, current);
    } catch {
      return response;
    }
  }
  throw new Error("Too many redirects.");
}

export async function edgeFetchUpstream(
  target: URL,
  init: { method?: string; signal?: AbortSignal | null } = {}
): Promise<Response> {
  const method = init.method ?? "GET";
  const first = await fetchRedirectSafe(target, {
    method,
    headers: edgeUpstreamHeaders(target),
    signal: init.signal,
  });
  if (first.ok || (first.status !== 401 && first.status !== 403)) return first;
  try {
    return await fetchRedirectSafe(target, {
      method,
      headers: edgePlainHeaders(),
      signal: init.signal,
    });
  } catch {
    return first;
  }
}

export function edgeRewritePlaylist(text: string, base: URL): string {
  const relay = (raw: string): string => {
    const absolute = new URL(raw, base).toString();
    return `/api/media?u=${encodeURIComponent(absolute)}`;
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${relay(uri)}"`);
      }
      return relay(trimmed);
    })
    .join("\n");
}

export function edgeDisguisedMediaType(body: ArrayBuffer): "video/mp2t" | "video/mp4" | null {
  const bytes = new Uint8Array(body);
  if (bytes.byteLength >= 376 && bytes[0] === 0x47 && bytes[188] === 0x47) {
    return "video/mp2t";
  }
  if (bytes.byteLength >= 12) {
    const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (box === "ftyp" || box === "styp" || box === "moof" || box === "sidx" || box === "moov") {
      return "video/mp4";
    }
  }
  return null;
}

export function edgeJson(request: Request, env: EdgeEnv | undefined, status: number, body: unknown, cacheControl?: string): Response {
  const headers = edgeBaseHeaders(request, env);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", cacheControl ?? (status === 200 ? "private, max-age=240" : "no-store"));
  return new Response(JSON.stringify(body), { status, headers });
}
