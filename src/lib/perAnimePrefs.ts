// ─────────────────────────────────────────────────────────────
//  Per-Anime Smart Memory
//
//  Persists per-animeId overrides for Sub/Dub language, playback speed,
//  subtitle timing offset, and audio mastering presets. Falls back
//  gracefully to global `playerSettings.ts` when no override exists.
// ─────────────────────────────────────────────────────────────

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { canonicalId } from "@/lib/catalogIds";
import { deviceJSONStorage } from "@/lib/deviceStorage";
import {
  clampSubtitleOffset,
  type AudioMasteringPrefs,
  type PlayerSettingsData,
} from "@/lib/playerSettings";

export type PerAnimeLang = "sub" | "dub";

export interface PerAnimePref {
  lang?: PerAnimeLang;
  speed?: number;
  subtitleOffset?: number;
  audio?: Partial<AudioMasteringPrefs>;
  updatedAt: number;
}

export type PerAnimePrefsMap = Record<string, PerAnimePref>;

export interface EffectiveAnimePrefs {
  lang: PerAnimeLang;
  speed: number;
  subtitleOffset: number;
  audio: AudioMasteringPrefs;
  hasOverride: boolean;
}

const ALLOWED_SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
const MAX_STORED_ANIME_PREFS = 200;

function sanitizeSpeed(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (ALLOWED_SPEEDS.includes(value as (typeof ALLOWED_SPEEDS)[number])) {
    return value;
  }
  const clamped = Math.min(2, Math.max(0.25, value));
  return Math.round(clamped * 4) / 4;
}

function sanitizeAudioOverride(raw: unknown): Partial<AudioMasteringPrefs> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: Partial<AudioMasteringPrefs> = {};
  let hasAny = false;
  if (typeof src.dialogueClarity === "boolean") {
    out.dialogueClarity = src.dialogueClarity;
    hasAny = true;
  }
  if (typeof src.lateNightLimiter === "boolean") {
    out.lateNightLimiter = src.lateNightLimiter;
    hasAny = true;
  }
  if (typeof src.spatialCrossfeed === "boolean") {
    out.spatialCrossfeed = src.spatialCrossfeed;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

export function sanitizeSinglePerAnimePref(raw: unknown): PerAnimePref | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;

  const lang: PerAnimeLang | undefined =
    src.lang === "sub" || src.lang === "dub" ? src.lang : undefined;
  const speed = sanitizeSpeed(src.speed);
  const subtitleOffset =
    typeof src.subtitleOffset === "number" && Number.isFinite(src.subtitleOffset)
      ? clampSubtitleOffset(src.subtitleOffset, 0)
      : undefined;
  const audio = sanitizeAudioOverride(src.audio);

  if (
    lang === undefined &&
    speed === undefined &&
    subtitleOffset === undefined &&
    audio === undefined
  ) {
    return null;
  }

  const updatedAt =
    typeof src.updatedAt === "number" && Number.isFinite(src.updatedAt) && src.updatedAt > 0
      ? Math.floor(src.updatedAt)
      : Date.now();

  const pref: PerAnimePref = { updatedAt };
  if (lang !== undefined) pref.lang = lang;
  if (speed !== undefined) pref.speed = speed;
  if (subtitleOffset !== undefined) pref.subtitleOffset = subtitleOffset;
  if (audio !== undefined) pref.audio = audio;
  return pref;
}

export function sanitizePerAnimePrefs(raw: unknown): PerAnimePrefsMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const entries: Array<[string, PerAnimePref]> = [];

  for (const [rawKey, value] of Object.entries(src)) {
    const key = canonicalId(rawKey).trim();
    if (!key) continue;
    const clean = sanitizeSinglePerAnimePref(value);
    if (clean) entries.push([key, clean]);
  }

  if (entries.length > MAX_STORED_ANIME_PREFS) {
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    entries.length = MAX_STORED_ANIME_PREFS;
  }

  const out: PerAnimePrefsMap = {};
  for (let i = 0; i < entries.length; i += 1) {
    out[entries[i][0]] = entries[i][1];
  }
  return out;
}

export function getPerAnimePref(
  map: PerAnimePrefsMap,
  animeId: string | null | undefined
): PerAnimePref | undefined {
  if (!animeId) return undefined;
  const key = canonicalId(animeId);
  return map[key] ?? map[animeId];
}

export function resolveEffectiveAnimePrefs(
  animeId: string | null | undefined,
  map: PerAnimePrefsMap,
  globalSettings: Pick<PlayerSettingsData, "playback" | "subtitles" | "audio">
): EffectiveAnimePrefs {
  const override = getPerAnimePref(map, animeId);
  if (!override) {
    return {
      lang: globalSettings.playback.defaultLang,
      speed: globalSettings.playback.defaultSpeed,
      subtitleOffset: globalSettings.subtitles.offset,
      audio: { ...globalSettings.audio },
      hasOverride: false,
    };
  }

  return {
    lang: override.lang ?? globalSettings.playback.defaultLang,
    speed: override.speed ?? globalSettings.playback.defaultSpeed,
    subtitleOffset: override.subtitleOffset ?? globalSettings.subtitles.offset,
    audio: {
      dialogueClarity:
        override.audio?.dialogueClarity ?? globalSettings.audio.dialogueClarity,
      lateNightLimiter:
        override.audio?.lateNightLimiter ?? globalSettings.audio.lateNightLimiter,
      spatialCrossfeed:
        override.audio?.spatialCrossfeed ?? globalSettings.audio.spatialCrossfeed,
    },
    hasOverride: true,
  };
}

export interface PerAnimePrefPatch {
  lang?: PerAnimeLang;
  speed?: number;
  subtitleOffset?: number;
  audio?: Partial<AudioMasteringPrefs>;
}

interface PerAnimePrefsStore {
  prefs: PerAnimePrefsMap;
  setAnimePref: (animeId: string, patch: PerAnimePrefPatch) => void;
  clearAnimePref: (animeId: string) => void;
  importPrefs: (raw: unknown) => void;
  resetAll: () => void;
}

const usePerAnimePrefs = create<PerAnimePrefsStore>()(
  persist(
    (set) => ({
      prefs: {},
      setAnimePref: (animeId, patch) => {
        const key = canonicalId(animeId).trim();
        if (!key) return;
        set((state) => {
          const prev = state.prefs[key];
          const mergedRaw: PerAnimePref = {
            ...(prev ?? { updatedAt: Date.now() }),
            ...patch,
            audio:
              patch.audio || prev?.audio
                ? { ...(prev?.audio ?? {}), ...(patch.audio ?? {}) }
                : undefined,
            updatedAt: Date.now(),
          };
          const clean = sanitizeSinglePerAnimePref(mergedRaw);
          if (!clean) return state;
          const next = sanitizePerAnimePrefs({
            ...state.prefs,
            [key]: clean,
          });
          return { prefs: next };
        });
      },
      clearAnimePref: (animeId) => {
        const key = canonicalId(animeId).trim();
        if (!key) return;
        set((state) => {
          if (!state.prefs[key]) return state;
          const next = { ...state.prefs };
          delete next[key];
          return { prefs: next };
        });
      },
      importPrefs: (raw) => set({ prefs: sanitizePerAnimePrefs(raw) }),
      resetAll: () => set({ prefs: {} }),
    }),
    {
      storage: deviceJSONStorage(),
      name: "otaku-per-anime-prefs",
      version: 1,
      merge: (saved, current) => {
        const persisted =
          saved && typeof saved === "object" && "prefs" in saved
            ? (saved as { prefs?: unknown }).prefs
            : saved;
        return {
          ...current,
          prefs: sanitizePerAnimePrefs(persisted),
        };
      },
    }
  )
);

export default usePerAnimePrefs;
