// ─────────────────────────────────────────────────────────────
//  1-Tap Live Subtitle Auto-Translation Client + IndexedDB Cache
//
//  Caches translated VTT cue arrays in IndexedDB keyed by
//  `episodeId::targetLang` so replaying an episode loads
//  translated tracks instantaneously with zero network roundtrips.
// ─────────────────────────────────────────────────────────────

import { apiUrl } from "@/lib/apiOrigin";
import type { VttCue } from "@/lib/subtitles";

export interface SubtitleTranslateLanguage {
  code: string;
  label: string;
}

export const AUTO_TRANSLATE_LANGUAGES: readonly SubtitleTranslateLanguage[] = [
  { code: "es", label: "Spanish (Español)" },
  { code: "fr", label: "French (Français)" },
  { code: "de", label: "German (Deutsch)" },
  { code: "pt", label: "Portuguese (Português)" },
  { code: "ja", label: "Japanese (日本語)" },
  { code: "ko", label: "Korean (한국어)" },
  { code: "zh", label: "Chinese (中文)" },
  { code: "hi", label: "Hindi (हिन्दी)" },
  { code: "ar", label: "Arabic (العربية)" },
  { code: "id", label: "Indonesian (Bahasa)" },
  { code: "en", label: "English" },
] as const;

export interface CachedTranslatedTrack {
  key: string;
  episodeId: string;
  targetLang: string;
  cues: VttCue[];
  savedAt: number;
}

const DB_NAME = "zenkai-translated-subs-v1";
const STORE_NAME = "tracks";
const MEMORY_FALLBACK = new Map<string, CachedTranslatedTrack>();

export function subtitleTranslationKey(episodeId: string, targetLang: string): string {
  return `${episodeId.trim()}::${targetLang.trim().toLowerCase()}`;
}

function openTranslationDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function readCachedTranslatedTrack(
  episodeId: string,
  targetLang: string
): Promise<CachedTranslatedTrack | null> {
  const key = subtitleTranslationKey(episodeId, targetLang);
  const mem = MEMORY_FALLBACK.get(key);
  if (mem) return mem;

  const db = await openTranslationDb();
  if (!db) return null;

  return await new Promise<CachedTranslatedTrack | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => {
        const result = (req.result as CachedTranslatedTrack | undefined) ?? null;
        if (result) MEMORY_FALLBACK.set(key, result);
        resolve(result);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function writeCachedTranslatedTrack(
  episodeId: string,
  targetLang: string,
  cues: VttCue[]
): Promise<void> {
  const key = subtitleTranslationKey(episodeId, targetLang);
  const record: CachedTranslatedTrack = {
    key,
    episodeId,
    targetLang,
    cues,
    savedAt: Date.now(),
  };
  MEMORY_FALLBACK.set(key, record);

  const db = await openTranslationDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function clearSubtitleTranslationMemoryCache(): void {
  MEMORY_FALLBACK.clear();
}

export interface SubtitleTranslationResult {
  cues: VttCue[];
  fromCache: boolean;
  degraded: boolean;
  notice: string | null;
  translatedCount: number;
}

export interface SubtitleTranslationFeedback {
  applied: boolean;
  badge: string;
  notice: string | null;
}

export function resolveSubtitleTranslationFeedback(
  langCode: string,
  result: Pick<SubtitleTranslationResult, "fromCache" | "degraded" | "notice" | "translatedCount">
): SubtitleTranslationFeedback {
  const upperLang = langCode.trim().toUpperCase();
  if (result.degraded) {
    const fallbackNotice =
      result.translatedCount > 0
        ? `Partial translation (${upperLang}); some cues kept in original language.`
        : "Live subtitle translation is unavailable on this server; showing original cues.";
    const message = result.notice?.trim() || fallbackNotice;
    return {
      applied: result.translatedCount > 0,
      badge: message,
      notice: message,
    };
  }
  return {
    applied: true,
    badge: result.fromCache
      ? `Translated (${upperLang} · cached)`
      : `Translated (${upperLang})`,
    notice: null,
  };
}

export async function translateSubtitlesWithCache(input: {
  episodeId: string;
  targetLang: string;
  cues: readonly VttCue[];
  fetchImpl?: typeof fetch;
}): Promise<SubtitleTranslationResult> {
  const existing = await readCachedTranslatedTrack(input.episodeId, input.targetLang);
  if (existing && existing.cues.length > 0) {
    return {
      cues: existing.cues,
      fromCache: true,
      degraded: false,
      notice: null,
      translatedCount: existing.cues.length,
    };
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const endpoint = apiUrl("/api/translate-subtitles");
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      episodeId: input.episodeId,
      targetLang: input.targetLang,
      cues: input.cues.map((c) => ({ start: c.start, end: c.end, text: c.text })),
    }),
  });

  if (!response.ok) {
    throw new Error(`Subtitle translation failed (HTTP ${response.status})`);
  }

  const data = (await response.json()) as {
    cues?: Array<{ start: number; end: number; text: string }>;
    degraded?: boolean;
    notice?: string | null;
    translatedCount?: number;
  };

  const translatedCues: VttCue[] = Array.isArray(data.cues)
    ? data.cues.map((item, idx) => ({
        ...(input.cues[idx] ?? { start: item.start, end: item.end, text: item.text }),
        start: item.start,
        end: item.end,
        text: item.text,
        lines: undefined,
      }))
    : [...input.cues];

  const degraded = Boolean(data.degraded);
  const translatedCount =
    typeof data.translatedCount === "number" && Number.isFinite(data.translatedCount)
      ? Math.max(0, data.translatedCount)
      : degraded
        ? 0
        : translatedCues.length;

  if (!degraded && translatedCues.length > 0) {
    await writeCachedTranslatedTrack(input.episodeId, input.targetLang, translatedCues);
  }

  return {
    cues: translatedCues,
    fromCache: false,
    degraded,
    notice: typeof data.notice === "string" ? data.notice : null,
    translatedCount,
  };
}
