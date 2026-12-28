// ─────────────────────────────────────────────────────────────
//  Pluggable Wave 3 External Adapters (SSRF-Sandboxed)
//
//  Opt-in Wave 3 adapters wired into source resolution:
//    1. `consumet-bridge`  — configurable Consumet-compatible endpoint
//    2. `tmdb-movie-bridge` — configurable TMDB/movie metadata & embed bridge
//    3. `user-resolver`    — browser-direct user-configured JSON resolver URL
//
//  Every adapter URL and every returned stream/track URL passes
//  strict SSRF sandboxing (reusing Phase 2's 128-bit IPv6 + IPv4
//  private/CGNAT `isPrivateIp128` validator and blocking unsafe
//  schemes, credentials, localhost, and internal hostnames).
// ─────────────────────────────────────────────────────────────

import { createAbortController } from "@/lib/browserCompat";
import { safeReadDeviceJSON, safeWriteDeviceJSON } from "@/lib/deviceStorage";
import type { NativeIds } from "@/lib/nativeSource";
import { classifySourceQuality, type SourceQualityTier } from "@/lib/sourceQuality";
import { isPrivateIp128 } from "@/server/mediaFastPath";
import type { StreamLang } from "@/server/stream";

export type ExternalAdapterId = "consumet-bridge" | "tmdb-movie-bridge" | "user-resolver";

export interface ExternalAdapterSettings {
  consumetEnabled: boolean;
  consumetBaseUrl: string;
  consumetProvider: string;
  tmdbEnabled: boolean;
  tmdbBridgeUrl: string;
  userResolverEnabled: boolean;
  userResolverUrlTemplate: string;
}

export const EXTERNAL_ADAPTER_DEFAULTS: ExternalAdapterSettings = {
  consumetEnabled: false,
  consumetBaseUrl: "",
  consumetProvider: "gogoanime",
  tmdbEnabled: false,
  tmdbBridgeUrl: "",
  userResolverEnabled: false,
  userResolverUrlTemplate: "",
};

const STORAGE_KEY = "zenkai-wave3-adapters-v1";
const DEFAULT_ADAPTER_TIMEOUT_MS = 5_000;

export interface SsrfValidationOptions {
  /** Allow `http:` in addition to `https:` (disabled by default for remote Wave 3 adapters). */
  allowHttp?: boolean;
  /** Allow `blob:` URLs (only for local BYOS files, never for remote adapters). */
  allowBlob?: boolean;
}

export interface SsrfValidationResult {
  ok: boolean;
  url?: string;
  reason?: string;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "169.254.169.254",
  "0.0.0.0",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
  ".intranet",
  ".corp",
];

function isIpLiteral(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (!bare) return false;
  // IPv6 literal
  if (bare.includes(":")) return true;
  // Standard dotted IPv4, integer IPv4, hex/octal IPv4 (e.g. 0x7f000001, 2130706433, 0177.0.0.1)
  if (/^\d+$/.test(bare)) return true;
  if (/^0x[0-9a-f]+$/i.test(bare)) return true;
  if (/^[0-9a-fx.]+$/i.test(bare) && bare.split(".").every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p))) {
    return true;
  }
  return false;
}

/**
 * Strictly validates a remote URL against SSRF, private/CGNAT IPv4 & 128-bit IPv6
 * ranges, metadata endpoints, embedded credentials, and unsafe schemes.
 */
export function validateExternalAdapterUrl(
  rawUrl: string,
  options: SsrfValidationOptions = {}
): SsrfValidationResult {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return { ok: false, reason: "Empty URL" };
  if (trimmed.length > 4096) return { ok: false, reason: "URL too long" };

  if (options.allowBlob && /^blob:https?:\/\//i.test(trimmed)) {
    return { ok: true, url: trimmed };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Malformed URL" };
  }

  const protocol = parsed.protocol.toLowerCase();
  const allowedProtocols = options.allowHttp ? new Set(["https:", "http:"]) : new Set(["https:"]);
  if (!allowedProtocols.has(protocol)) {
    return { ok: false, reason: `Blocked scheme: ${protocol}` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Credentials in URL are not allowed" };
  }

  const bareHost = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
  if (!bareHost) {
    return { ok: false, reason: "Missing hostname" };
  }

  if (BLOCKED_HOSTNAMES.has(bareHost)) {
    return { ok: false, reason: `Blocked internal hostname: ${bareHost}` };
  }

  for (let i = 0; i < BLOCKED_HOST_SUFFIXES.length; i += 1) {
    if (bareHost.endsWith(BLOCKED_HOST_SUFFIXES[i])) {
      return { ok: false, reason: `Blocked internal domain: ${bareHost}` };
    }
  }

  // Check IP literals using Phase 2's 128-bit IPv6 + IPv4 private/CGNAT validator
  if (isIpLiteral(bareHost)) {
    // Reject non-canonical integer/hex/octal IPv4 encodings outright as SSRF bypass attempts
    if (!bareHost.includes(":") && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(bareHost)) {
      return { ok: false, reason: "Non-canonical IP encoding blocked" };
    }
    if (isPrivateIp128(bareHost)) {
      return { ok: false, reason: `Blocked private/CGNAT/loopback IP: ${bareHost}` };
    }
  }

  // Also reject nip.io / sslip.io / xip.io style embedded private IPs
  const embeddedIpv4 = bareHost.match(/(?:^|[.-])(\d{1,3}[.-]\d{1,3}[.-]\d{1,3}[.-]\d{1,3})(?:[.-]|$)/);
  if (embeddedIpv4) {
    const candidateIp = embeddedIpv4[1].replace(/-/g, ".");
    if (isPrivateIp128(candidateIp)) {
      return { ok: false, reason: `Blocked embedded private IP hostname: ${bareHost}` };
    }
  }

  return { ok: true, url: parsed.toString() };
}

export function loadExternalAdaptersConfig(): ExternalAdapterSettings {
  const stored = safeReadDeviceJSON<Partial<ExternalAdapterSettings>>(STORAGE_KEY, {});
  return {
    consumetEnabled: Boolean(stored.consumetEnabled),
    consumetBaseUrl: typeof stored.consumetBaseUrl === "string" ? stored.consumetBaseUrl.trim() : "",
    consumetProvider:
      typeof stored.consumetProvider === "string" && stored.consumetProvider.trim()
        ? stored.consumetProvider.trim().replace(/[^a-z0-9_-]/gi, "")
        : EXTERNAL_ADAPTER_DEFAULTS.consumetProvider,
    tmdbEnabled: Boolean(stored.tmdbEnabled),
    tmdbBridgeUrl: typeof stored.tmdbBridgeUrl === "string" ? stored.tmdbBridgeUrl.trim() : "",
    userResolverEnabled: Boolean(stored.userResolverEnabled),
    userResolverUrlTemplate:
      typeof stored.userResolverUrlTemplate === "string" ? stored.userResolverUrlTemplate.trim() : "",
  };
}

export function saveExternalAdaptersConfig(
  patch: Partial<ExternalAdapterSettings>
): ExternalAdapterSettings {
  const current = loadExternalAdaptersConfig();
  const next: ExternalAdapterSettings = {
    ...current,
    ...patch,
    consumetProvider:
      typeof (patch.consumetProvider ?? current.consumetProvider) === "string"
        ? (patch.consumetProvider ?? current.consumetProvider).trim().replace(/[^a-z0-9_-]/gi, "") ||
          EXTERNAL_ADAPTER_DEFAULTS.consumetProvider
        : EXTERNAL_ADAPTER_DEFAULTS.consumetProvider,
  };
  safeWriteDeviceJSON(STORAGE_KEY, next);
  return next;
}

export interface Wave3ResolveContext {
  ids: NativeIds;
  ep: number | string;
  lang: StreamLang;
  title?: string;
  tmdbId?: number | null;
  config?: ExternalAdapterSettings;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface Wave3ResolvedStream {
  adapterId: ExternalAdapterId;
  sourceId: string;
  label: string;
  playlist: string;
  tracks: { url: string; label: string }[];
  referer?: string | null;
  quality: SourceQualityTier;
  resolvedMs: number;
}

function sanitizeReturnedTracks(raw: unknown): { url: string; label: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { url: string; label: string }[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawUrl = typeof rec.url === "string" ? rec.url : typeof rec.file === "string" ? rec.file : "";
    const check = validateExternalAdapterUrl(rawUrl);
    if (!check.ok || !check.url) continue;
    const label =
      typeof rec.label === "string" && rec.label.trim()
        ? rec.label.trim()
        : typeof rec.lang === "string" && rec.lang.trim()
          ? rec.lang.trim()
          : `Subtitle ${out.length + 1}`;
    out.push({ url: check.url, label });
  }
  return out;
}

function pickBestSourceUrl(payload: Record<string, unknown>): { url: string; qualityHint: string } | null {
  const directUrl =
    typeof payload.playlist === "string"
      ? payload.playlist
      : typeof payload.url === "string"
        ? payload.url
        : typeof payload.streamUrl === "string"
          ? payload.streamUrl
          : "";
  if (directUrl) {
    const hint = typeof payload.quality === "string" ? payload.quality : "";
    return { url: directUrl, qualityHint: hint };
  }

  const sources = Array.isArray(payload.sources) ? payload.sources : [];
  let fallback: { url: string; qualityHint: string } | null = null;
  for (let i = 0; i < sources.length; i += 1) {
    const item = sources[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const candidateUrl = typeof rec.url === "string" ? rec.url : "";
    if (!candidateUrl) continue;
    const qualityHint = typeof rec.quality === "string" ? rec.quality : "";
    if (/1080|default|auto|bd|web/i.test(qualityHint) || rec.isM3U8 === true) {
      return { url: candidateUrl, qualityHint };
    }
    if (!fallback) fallback = { url: candidateUrl, qualityHint };
  }
  return fallback;
}

async function fetchAdapterJson(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  parentSignal?: AbortSignal
): Promise<Record<string, unknown> | null> {
  const check = validateExternalAdapterUrl(url);
  if (!check.ok || !check.url) return null;

  const controller = createAbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) return null;
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs));
  try {
    const res = await fetchImpl(check.url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

export function buildUserResolverUrl(template: string, ctx: Pick<Wave3ResolveContext, "ids" | "ep" | "lang" | "title" | "tmdbId">): string {
  return template
    .replace(/\{malId\}/g, encodeURIComponent(String(ctx.ids.malId ?? "")))
    .replace(/\{aniListId\}/g, encodeURIComponent(String(ctx.ids.aniListId ?? "")))
    .replace(/\{tmdbId\}/g, encodeURIComponent(String(ctx.tmdbId ?? "")))
    .replace(/\{ep\}/g, encodeURIComponent(String(ctx.ep)))
    .replace(/\{lang\}/g, encodeURIComponent(ctx.lang))
    .replace(/\{title\}/g, encodeURIComponent(ctx.title ?? ""));
}

async function resolveSingleAdapter(
  adapterId: ExternalAdapterId,
  endpointUrl: string,
  label: string,
  ctx: Wave3ResolveContext,
  fetchImpl: typeof fetch
): Promise<Wave3ResolvedStream | null> {
  const startedAt = Date.now();
  const payload = await fetchAdapterJson(
    endpointUrl,
    ctx.timeoutMs ?? DEFAULT_ADAPTER_TIMEOUT_MS,
    fetchImpl,
    ctx.signal
  );
  if (!payload) return null;

  const picked = pickBestSourceUrl(payload);
  if (!picked) return null;

  const streamCheck = validateExternalAdapterUrl(picked.url);
  if (!streamCheck.ok || !streamCheck.url) return null;

  let referer: string | null = null;
  const headersObj =
    payload.headers && typeof payload.headers === "object"
      ? (payload.headers as Record<string, unknown>)
      : null;
  const rawRef =
    typeof payload.referer === "string"
      ? payload.referer
      : typeof headersObj?.Referer === "string"
        ? headersObj.Referer
        : typeof headersObj?.referer === "string"
          ? headersObj.referer
          : "";
  if (rawRef) {
    const refCheck = validateExternalAdapterUrl(rawRef);
    if (refCheck.ok && refCheck.url) referer = refCheck.url;
  }

  const tracks = sanitizeReturnedTracks(payload.subtitles ?? payload.tracks);
  const qualityInfo = classifySourceQuality({
    url: streamCheck.url,
    title: ctx.title,
    label: typeof payload.label === "string" ? payload.label : label,
    metadata: picked.qualityHint,
  });

  return {
    adapterId,
    sourceId: `wave3-${adapterId}`,
    label: typeof payload.label === "string" && payload.label.trim() ? payload.label.trim() : label,
    playlist: streamCheck.url,
    tracks,
    referer,
    quality: qualityInfo.tier,
    resolvedMs: Math.max(1, Date.now() - startedAt),
  };
}

/**
 * Runs all enabled opt-in Wave 3 external adapters in parallel under strict SSRF sandboxing.
 */
export async function resolveWave3ExternalAdapters(
  ctx: Wave3ResolveContext
): Promise<Wave3ResolvedStream[]> {
  const cfg = ctx.config ?? loadExternalAdaptersConfig();
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return [];

  const tasks: Promise<Wave3ResolvedStream | null>[] = [];

  if (cfg.consumetEnabled && cfg.consumetBaseUrl) {
    const base = cfg.consumetBaseUrl.replace(/\/+$/, "");
    const provider = encodeURIComponent(cfg.consumetProvider || "gogoanime");
    const params = new URLSearchParams({
      ep: String(ctx.ep),
      lang: ctx.lang,
    });
    if (ctx.ids.malId) params.set("malId", String(ctx.ids.malId));
    if (ctx.ids.aniListId) params.set("aniListId", String(ctx.ids.aniListId));
    if (ctx.title) params.set("title", ctx.title);
    const endpoint = `${base}/anime/${provider}/watch?${params.toString()}`;
    tasks.push(
      resolveSingleAdapter("consumet-bridge", endpoint, `Consumet (${cfg.consumetProvider})`, ctx, fetchImpl)
    );
  }

  if (cfg.tmdbEnabled && cfg.tmdbBridgeUrl) {
    const base = cfg.tmdbBridgeUrl.replace(/\/+$/, "");
    const params = new URLSearchParams({
      ep: String(ctx.ep),
      lang: ctx.lang,
    });
    if (ctx.tmdbId) params.set("tmdbId", String(ctx.tmdbId));
    if (ctx.ids.malId) params.set("malId", String(ctx.ids.malId));
    if (ctx.ids.aniListId) params.set("aniListId", String(ctx.ids.aniListId));
    if (ctx.title) params.set("title", ctx.title);
    const endpoint = `${base}/resolve?${params.toString()}`;
    tasks.push(resolveSingleAdapter("tmdb-movie-bridge", endpoint, "TMDB Movie Bridge", ctx, fetchImpl));
  }

  if (cfg.userResolverEnabled && cfg.userResolverUrlTemplate) {
    const endpoint = buildUserResolverUrl(cfg.userResolverUrlTemplate, ctx);
    tasks.push(resolveSingleAdapter("user-resolver", endpoint, "User Resolver", ctx, fetchImpl));
  }

  if (tasks.length === 0) return [];

  const settled = await Promise.all(tasks);
  return settled.filter((item): item is Wave3ResolvedStream => item !== null);
}
