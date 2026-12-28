// ─────────────────────────────────────────────────────────────
//  Shared /api/dict/jisho Proxy Logic (Web Fetch pure)
//
//  Used by both Vercel (`api/dict/jisho.ts`) and Cloudflare Pages
//  (`functions/api/dict/jisho.ts`) with input sanitization,
//  rate-limit safety, bounded timeouts, and edge cache headers.
// ─────────────────────────────────────────────────────────────

export const JISHO_UPSTREAM_URL = "https://jisho.org/api/v1/search/words";
export const JISHO_CACHE_CONTROL =
  "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400";

export interface JishoProxyEntry {
  word: string;
  reading: string;
  meanings: string[];
  partOfSpeech: string[];
  jlpt?: string;
  common: boolean;
}

export interface JishoProxyResult {
  keyword: string;
  entries: JishoProxyEntry[];
  rateLimited: boolean;
  degraded: boolean;
  notice?: string;
}

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 45;
const rateTracker = new Map<string, { count: number; resetAt: number }>();

export function sanitizeJishoKeyword(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 64);
}

export function checkJishoRateLimit(clientKey: string, now = Date.now()): boolean {
  const key = clientKey || "anon";
  if (rateTracker.size > 512) {
    for (const [k, v] of rateTracker.entries()) {
      if (v.resetAt <= now) rateTracker.delete(k);
    }
  }
  const existing = rateTracker.get(key);
  if (!existing || existing.resetAt <= now) {
    rateTracker.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (existing.count >= RATE_MAX_REQUESTS) {
    return false;
  }
  existing.count += 1;
  return true;
}

interface RawJishoResponse {
  data?: Array<{
    is_common?: boolean;
    jlpt?: string[];
    japanese?: Array<{ word?: string; reading?: string }>;
    senses?: Array<{
      english_definitions?: string[];
      parts_of_speech?: string[];
    }>;
  }>;
}

export async function queryJishoUpstream(
  keyword: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<JishoProxyResult> {
  const clean = sanitizeJishoKeyword(keyword);
  if (!clean) {
    return { keyword: "", entries: [], rateLimited: false, degraded: false };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(800, Math.min(8000, options.timeoutMs ?? 4000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `${JISHO_UPSTREAM_URL}?keyword=${encodeURIComponent(clean)}`;
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": "ZenkaiImmersionStudio/2.0",
      },
      signal: controller.signal,
    });

    if (res.status === 429) {
      return {
        keyword: clean,
        entries: [],
        rateLimited: true,
        degraded: true,
        notice: "Jisho API is temporarily rate-limited. Offline dictionary remains available.",
      };
    }

    if (!res.ok) {
      return {
        keyword: clean,
        entries: [],
        rateLimited: false,
        degraded: true,
        notice: `Jisho upstream returned HTTP ${res.status}.`,
      };
    }

    const raw = (await res.json()) as RawJishoResponse;
    const list = Array.isArray(raw?.data) ? raw.data : [];
    const entries: JishoProxyEntry[] = [];

    for (let i = 0; i < Math.min(5, list.length); i += 1) {
      const item = list[i];
      const jp = item?.japanese?.[0];
      const sense = item?.senses?.[0];
      const word = jp?.word || jp?.reading || clean;
      const reading = jp?.reading || jp?.word || clean;
      const meanings = Array.isArray(sense?.english_definitions)
        ? sense.english_definitions.filter((m): m is string => typeof m === "string").slice(0, 6)
        : [];
      const partOfSpeech = Array.isArray(sense?.parts_of_speech)
        ? sense.parts_of_speech.filter((p): p is string => typeof p === "string").slice(0, 4)
        : [];
      if (meanings.length === 0) continue;
      entries.push({
        word,
        reading,
        meanings,
        partOfSpeech,
        jlpt: Array.isArray(item?.jlpt) && item.jlpt.length > 0 ? item.jlpt[0].toUpperCase() : undefined,
        common: Boolean(item?.is_common),
      });
    }

    return {
      keyword: clean,
      entries,
      rateLimited: false,
      degraded: false,
    };
  } catch {
    return {
      keyword: clean,
      entries: [],
      rateLimited: false,
      degraded: true,
      notice: "Jisho dictionary lookup timed out. Using offline dictionary.",
    };
  } finally {
    clearTimeout(timer);
  }
}
