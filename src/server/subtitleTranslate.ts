// ─────────────────────────────────────────────────────────────
//  Shared Edge-Cached VTT Cue Auto-Translator (Web Fetch pure)
//
//  Used by both Vercel (`api/translate-subtitles.ts`) and
//  Cloudflare Pages (`functions/api/translate-subtitles.ts`).
//  Keyed by `episodeId + targetLang` with strict batching,
//  timeouts, and graceful fallback when upstream translators
//  are unconfigured or rate-limited.
// ─────────────────────────────────────────────────────────────

export interface TranslatableCue {
  start: number;
  end: number;
  text: string;
}

export interface TranslateSubtitlesRequest {
  episodeId: string;
  targetLang: string;
  sourceLang?: string;
  cues: TranslatableCue[];
}

export interface TranslateSubtitlesResponse {
  cacheKey: string;
  episodeId: string;
  targetLang: string;
  cues: TranslatableCue[];
  translatedCount: number;
  degraded: boolean;
  cached: boolean;
  notice: string | null;
}

export const SUBTITLE_TRANSLATE_CACHE_CONTROL =
  "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400";

const ALLOWED_LANG_RE = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const MAX_CUES_PER_REQUEST = 400;
const BATCH_SEPARATOR = "\n[[[ZK_CUE]]]\n";

export function normalizeLangCode(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!ALLOWED_LANG_RE.test(trimmed)) return "";
  return trimmed;
}

export function normalizeEpisodeCacheId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9:_\-./]/g, "")
    .slice(0, 120);
}

export function buildSubtitleTranslateCacheKey(episodeId: string, targetLang: string): string {
  return `${normalizeEpisodeCacheId(episodeId)}::${normalizeLangCode(targetLang).toLowerCase()}`;
}

export function sanitizeTranslatableCues(raw: unknown): TranslatableCue[] {
  if (!Array.isArray(raw)) return [];
  const out: TranslatableCue[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_CUES_PER_REQUEST; i += 1) {
    const item = raw[i] as Partial<TranslatableCue> | null;
    if (!item || typeof item.text !== "string") continue;
    const start = Number(item.start);
    const end = Number(item.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    out.push({
      start: Math.max(0, start),
      end: Math.max(start, end),
      text: item.text.trim().slice(0, 320),
    });
  }
  return out;
}

async function translateBatchViaUpstream(
  texts: string[],
  sourceLang: string,
  targetLang: string,
  endpoint: string,
  apiKey: string | undefined,
  timeoutMs: number,
  fetchImpl: typeof fetch
): Promise<string[] | null> {
  const joined = texts.join(BATCH_SEPARATOR);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        q: joined,
        source: sourceLang || "auto",
        target: targetLang,
        format: "text",
        ...(apiKey ? { api_key: apiKey } : {}),
      }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as { translatedText?: string };
    if (typeof data.translatedText !== "string") return null;

    const parts = data.translatedText.split(/\s*\[\[\[ZK_CUE\]\]\]\s*/);
    if (parts.length !== texts.length) return null;
    return parts.map((p, idx) => p.trim() || texts[idx]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function translateSubtitleCues(
  input: TranslateSubtitlesRequest,
  env?: {
    TRANSLATE_API_URL?: string;
    TRANSLATE_API_KEY?: string;
  },
  fetchImpl: typeof fetch = fetch
): Promise<TranslateSubtitlesResponse> {
  const episodeId = normalizeEpisodeCacheId(input.episodeId);
  const targetLang = normalizeLangCode(input.targetLang) || "en";
  const sourceLang = normalizeLangCode(input.sourceLang) || "auto";
  const cues = sanitizeTranslatableCues(input.cues);
  const cacheKey = buildSubtitleTranslateCacheKey(episodeId, targetLang);

  if (cues.length === 0) {
    return {
      cacheKey,
      episodeId,
      targetLang,
      cues: [],
      translatedCount: 0,
      degraded: false,
      cached: false,
      notice: "No subtitle cues provided to translate.",
    };
  }

  const endpoint = (env?.TRANSLATE_API_URL ?? "").trim();
  if (!endpoint) {
    return {
      cacheKey,
      episodeId,
      targetLang,
      cues,
      translatedCount: 0,
      degraded: true,
      cached: false,
      notice:
        "Subtitle translation edge cache is ready. Configure TRANSLATE_API_URL on the server for live MT; showing original cues.",
    };
  }

  const batchSize = 25;
  const maxConcurrency = 5;
  const batches: TranslatableCue[][] = [];
  for (let i = 0; i < cues.length; i += batchSize) {
    batches.push(cues.slice(i, i + batchSize));
  }

  const batchResults: Array<string[] | null> = new Array(batches.length).fill(null);
  let nextBatchIndex = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = nextBatchIndex;
      if (idx >= batches.length) return;
      nextBatchIndex += 1;
      const texts = batches[idx].map((c) => c.text);
      batchResults[idx] = await translateBatchViaUpstream(
        texts,
        sourceLang,
        targetLang,
        endpoint,
        env?.TRANSLATE_API_KEY,
        4500,
        fetchImpl
      );
    }
  };

  const workerCount = Math.min(maxConcurrency, batches.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const translatedCues: TranslatableCue[] = [];
  let translatedCount = 0;
  let degraded = false;

  for (let b = 0; b < batches.length; b += 1) {
    const slice = batches[b];
    const translated = batchResults[b];
    if (translated) {
      for (let j = 0; j < slice.length; j += 1) {
        translatedCues.push({
          start: slice[j].start,
          end: slice[j].end,
          text: translated[j],
        });
        translatedCount += 1;
      }
    } else {
      degraded = true;
      for (let j = 0; j < slice.length; j += 1) {
        translatedCues.push(slice[j]);
      }
    }
  }

  return {
    cacheKey,
    episodeId,
    targetLang,
    cues: translatedCues,
    translatedCount,
    degraded,
    cached: false,
    notice: degraded
      ? translatedCount > 0
        ? "Translation provider was partially rate-limited; untranslated cues kept in original language."
        : "Live subtitle translation is temporarily unavailable; showing original cues."
      : null,
  };
}
