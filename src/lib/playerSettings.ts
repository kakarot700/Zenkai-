// ─────────────────────────────────────────────────────────────
//  Player, Subtitle Studio, Streaming, Download & Performance preferences.
//
//  Persisted locally via Zustand + deviceJSONStorage with strict sanitization
//  so imported or stale storage payloads can never corrupt state.
// ─────────────────────────────────────────────────────────────

import type { CSSProperties } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { deviceJSONStorage } from "@/lib/deviceStorage";

export type SubtitleEnabledMode = "sub" | "always" | "off";
export type SubtitleFont = "cinema" | "sans" | "clean" | "rounded" | "serif" | "mono";
export type SubtitleWeight = "normal" | "medium" | "bold";
export type SubtitleBgColor = "black" | "navy" | "glass";
export type SubtitleEdge = "cinema" | "shadow" | "outline" | "raised" | "none";
export type SubtitlePosition = "bottom" | "mid" | "high";
export type QualityCap = "auto" | 1080 | 720 | 480 | 360;
export type DownloadSpeedMode = "turbo" | "balanced" | "saver";

export interface SubtitleSettings {
  enabledMode: SubtitleEnabledMode;
  /** Font scale in percent: 75..200 */
  size: number;
  font: SubtitleFont;
  weight: SubtitleWeight;
  color: string;
  /** Background opacity in percent: 0..100 */
  bgOpacity: number;
  bgColor: SubtitleBgColor;
  edge: SubtitleEdge;
  position: SubtitlePosition;
  /** Timing offset in seconds: -5..5 */
  offset: number;
}

export interface PlaybackSettings {
  defaultLang: "sub" | "dub";
  defaultSpeed: number;
  preferredQuality: QualityCap;
  autoSkipIntro: boolean;
  autoSkipOutro: boolean;
  showSkipButtons: boolean;
  upNextSeconds: 3 | 5 | 7 | 10;
  seekStep: 5 | 10 | 15 | 30;
  resumePosition: boolean;
  prefetchNext: boolean;
}

export interface StreamingSettings {
  /** Play every server inside Otaku's ad-free own player by default. */
  universalOwnPlayer: boolean;
  /** Race direct extractors in parallel in a single request. */
  parallelRace: boolean;
}

export interface DownloadSettings {
  defaultQuality: QualityCap;
  speedMode: DownloadSpeedMode;
  includeSubtitles: boolean;
}

export interface PerformanceSettings {
  /** Reduce backdrop blur radius for older devices & maximum FPS. */
  liteGlass: boolean;
  /** Subtle hardware-accelerated cinema ambient glow behind the player frame. */
  ambientGlow: boolean;
}

export interface PlayerSettingsData {
  subtitles: SubtitleSettings;
  playback: PlaybackSettings;
  streaming: StreamingSettings;
  downloads: DownloadSettings;
  performance: PerformanceSettings;
}

export const SUBTITLE_COLORS = [
  { id: "white", label: "Snow White", value: "#ffffff" },
  { id: "yellow", label: "Warm Gold", value: "#ffe87a" },
  { id: "sky", label: "Sky Mist", value: "#b6caff" },
  { id: "cyan", label: "Ice Cyan", value: "#9eeeff" },
  { id: "mint", label: "Soft Mint", value: "#a8f0c6" },
  { id: "rose", label: "Sakura", value: "#ffd2e1" },
] as const;

const ALLOWED_SUB_COLORS = new Set<string>(SUBTITLE_COLORS.map((c) => c.value));

export const PLAYER_SETTINGS_DEFAULTS: PlayerSettingsData = {
  subtitles: {
    enabledMode: "sub",
    size: 105,
    font: "cinema",
    weight: "bold",
    color: "#ffffff",
    bgOpacity: 0,
    bgColor: "black",
    edge: "cinema",
    position: "bottom",
    offset: 0,
  },
  playback: {
    defaultLang: "sub",
    defaultSpeed: 1,
    preferredQuality: "auto",
    autoSkipIntro: false,
    autoSkipOutro: false,
    showSkipButtons: true,
    upNextSeconds: 5,
    seekStep: 10,
    resumePosition: true,
    prefetchNext: true,
  },
  streaming: {
    universalOwnPlayer: true,
    parallelRace: true,
  },
  downloads: {
    defaultQuality: 720,
    speedMode: "turbo",
    includeSubtitles: true,
  },
  performance: {
    liteGlass: false,
    ambientGlow: true,
  },
};

export interface SubtitlePreset {
  id: string;
  label: string;
  hint: string;
  values: Partial<SubtitleSettings>;
}

export const SUBTITLE_PRESETS: SubtitlePreset[] = [
  {
    id: "anime-cinema",
    label: "Anime Cinema",
    hint: "Crisp white vector stroke — zero blocking box",
    values: {
      size: 105,
      font: "cinema",
      weight: "bold",
      color: "#ffffff",
      bgOpacity: 0,
      bgColor: "black",
      edge: "cinema",
      position: "bottom",
    },
  },
  {
    id: "classic-yellow",
    label: "Anime Classic",
    hint: "Warm gold text with razor-sharp outline",
    values: {
      size: 112,
      font: "rounded",
      weight: "bold",
      color: "#ffe87a",
      bgOpacity: 0,
      bgColor: "black",
      edge: "cinema",
      position: "bottom",
    },
  },
  {
    id: "cinema",
    label: "Cinema Glass",
    hint: "Crisp white with frosted dusk pill",
    values: {
      size: 105,
      font: "cinema",
      weight: "medium",
      color: "#ffffff",
      bgOpacity: 58,
      bgColor: "navy",
      edge: "shadow",
      position: "bottom",
    },
  },
  {
    id: "high-contrast",
    label: "High Contrast",
    hint: "Large text on solid dark backdrop",
    values: {
      size: 128,
      font: "clean",
      weight: "bold",
      color: "#ffffff",
      bgOpacity: 88,
      bgColor: "black",
      edge: "none",
      position: "bottom",
    },
  },
  {
    id: "liquid-glass",
    label: "Liquid Mist",
    hint: "Frosted translucent glass bar",
    values: {
      size: 105,
      font: "cinema",
      weight: "medium",
      color: "#ffffff",
      bgOpacity: 48,
      bgColor: "glass",
      edge: "shadow",
      position: "bottom",
    },
  },
];

const clampNum = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

const pickOne = <T extends string | number>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback;

export function sanitizePlayerSettings(raw: unknown): PlayerSettingsData {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const sub =
    src.subtitles && typeof src.subtitles === "object" && !Array.isArray(src.subtitles)
      ? (src.subtitles as Record<string, unknown>)
      : {};
  const pb =
    src.playback && typeof src.playback === "object" && !Array.isArray(src.playback)
      ? (src.playback as Record<string, unknown>)
      : {};
  const st =
    src.streaming && typeof src.streaming === "object" && !Array.isArray(src.streaming)
      ? (src.streaming as Record<string, unknown>)
      : {};
  const dl =
    src.downloads && typeof src.downloads === "object" && !Array.isArray(src.downloads)
      ? (src.downloads as Record<string, unknown>)
      : {};
  const perf =
    src.performance && typeof src.performance === "object" && !Array.isArray(src.performance)
      ? (src.performance as Record<string, unknown>)
      : {};

  const d = PLAYER_SETTINGS_DEFAULTS;

  return {
    subtitles: {
      enabledMode: pickOne(sub.enabledMode, ["sub", "always", "off"] as const, d.subtitles.enabledMode),
      size: Math.round(clampNum(sub.size, 75, 200, d.subtitles.size)),
      font: pickOne(sub.font, ["cinema", "sans", "clean", "rounded", "serif", "mono"] as const, d.subtitles.font),
      weight: pickOne(sub.weight, ["normal", "medium", "bold"] as const, d.subtitles.weight),
      color: typeof sub.color === "string" && ALLOWED_SUB_COLORS.has(sub.color) ? sub.color : d.subtitles.color,
      bgOpacity: Math.round(clampNum(sub.bgOpacity, 0, 100, d.subtitles.bgOpacity)),
      bgColor: pickOne(sub.bgColor, ["black", "navy", "glass"] as const, d.subtitles.bgColor),
      edge: pickOne(sub.edge, ["cinema", "shadow", "outline", "raised", "none"] as const, d.subtitles.edge),
      position: pickOne(sub.position, ["bottom", "mid", "high"] as const, d.subtitles.position),
      offset: Math.round(clampNum(sub.offset, -5, 5, d.subtitles.offset) * 4) / 4,
    },
    playback: {
      defaultLang: pickOne(pb.defaultLang, ["sub", "dub"] as const, d.playback.defaultLang),
      defaultSpeed: pickOne(pb.defaultSpeed, [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const, d.playback.defaultSpeed),
      preferredQuality: pickOne(pb.preferredQuality, ["auto", 1080, 720, 480, 360] as const, d.playback.preferredQuality),
      autoSkipIntro: typeof pb.autoSkipIntro === "boolean" ? pb.autoSkipIntro : d.playback.autoSkipIntro,
      autoSkipOutro: typeof pb.autoSkipOutro === "boolean" ? pb.autoSkipOutro : d.playback.autoSkipOutro,
      showSkipButtons: typeof pb.showSkipButtons === "boolean" ? pb.showSkipButtons : d.playback.showSkipButtons,
      upNextSeconds: pickOne(pb.upNextSeconds, [3, 5, 7, 10] as const, d.playback.upNextSeconds),
      seekStep: pickOne(pb.seekStep, [5, 10, 15, 30] as const, d.playback.seekStep),
      resumePosition: typeof pb.resumePosition === "boolean" ? pb.resumePosition : d.playback.resumePosition,
      prefetchNext: typeof pb.prefetchNext === "boolean" ? pb.prefetchNext : d.playback.prefetchNext,
    },
    streaming: {
      universalOwnPlayer:
        typeof st.universalOwnPlayer === "boolean" ? st.universalOwnPlayer : d.streaming.universalOwnPlayer,
      parallelRace: typeof st.parallelRace === "boolean" ? st.parallelRace : d.streaming.parallelRace,
    },
    downloads: {
      defaultQuality: pickOne(dl.defaultQuality, ["auto", 1080, 720, 480, 360] as const, d.downloads.defaultQuality),
      speedMode: pickOne(dl.speedMode, ["turbo", "balanced", "saver"] as const, d.downloads.speedMode),
      includeSubtitles:
        typeof dl.includeSubtitles === "boolean" ? dl.includeSubtitles : d.downloads.includeSubtitles,
    },
    performance: {
      liteGlass: typeof perf.liteGlass === "boolean" ? perf.liteGlass : d.performance.liteGlass,
      ambientGlow: typeof perf.ambientGlow === "boolean" ? perf.ambientGlow : d.performance.ambientGlow,
    },
  };
}

export function downloadConcurrencyFor(mode: DownloadSpeedMode): { start: number; max: number } {
  switch (mode) {
    case "turbo":
      return { start: 20, max: 32 };
    case "saver":
      return { start: 6, max: 8 };
    default:
      return { start: 12, max: 18 };
  }
}

const FONT_FAMILIES: Record<SubtitleFont, string> = {
  cinema: '"Plus Jakarta Sans", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  sans: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  clean: 'system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif',
  rounded: '"SF Pro Rounded", "Nunito", "Plus Jakarta Sans", ui-rounded, system-ui, sans-serif',
  serif: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
  mono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
};

const FONT_WEIGHTS: Record<SubtitleWeight, number> = {
  normal: 500,
  medium: 600,
  bold: 700,
};

const EDGE_SHADOWS: Record<SubtitleEdge, string> = {
  none: "none",
  cinema: "0 2px 6px rgba(0, 0, 0, 0.92), 0 0 14px rgba(0, 0, 0, 0.55)",
  shadow: "0 2px 6px rgba(0, 0, 0, 0.92), 0 1px 2px rgba(0, 0, 0, 0.96)",
  raised: "0 2px 0 rgba(0, 0, 0, 0.95), 0 4px 10px rgba(0, 0, 0, 0.8)",
  outline:
    "-1.5px -1.5px 0 rgba(0,0,0,0.96), 1.5px -1.5px 0 rgba(0,0,0,0.96), -1.5px 1.5px 0 rgba(0,0,0,0.96), 1.5px 1.5px 0 rgba(0,0,0,0.96), 0 2px 6px rgba(0,0,0,0.9)",
};

export function subtitleBoxStyle(sub: SubtitleSettings, compact = false): CSSProperties {
  const alpha = sub.bgOpacity / 100;
  let backgroundColor = "transparent";
  let backdropFilter: string | undefined;
  let border: string | undefined;

  if (alpha > 0.01) {
    if (sub.bgColor === "black") {
      backgroundColor = `rgba(6, 8, 12, ${alpha.toFixed(2)})`;
    } else if (sub.bgColor === "navy") {
      backgroundColor = `rgba(18, 25, 44, ${alpha.toFixed(2)})`;
    } else {
      backgroundColor = `rgba(28, 38, 66, ${(alpha * 0.82).toFixed(2)})`;
      backdropFilter = "blur(14px) saturate(1.4)";
      border = "1px solid rgba(255, 255, 255, 0.16)";
    }
  }

  const scale = sub.size / 100;
  // Scale proportionally to the video player container (cqi) so subtitles look
  // identical to Blu-ray/Crunchyroll in mobile portrait, desktop, theater & 4K fullscreen.
  const fontSize = compact
    ? `clamp(${Math.round(14 * scale)}px, ${(2.1 * scale).toFixed(2)}vw, ${Math.round(23 * scale)}px)`
    : `clamp(${Math.round(13 * scale)}px, ${(3.15 * scale).toFixed(2)}cqi, ${Math.round(38 * scale)}px)`;

  const useVectorStroke = sub.edge === "cinema";

  return {
    fontFamily: FONT_FAMILIES[sub.font],
    fontWeight: FONT_WEIGHTS[sub.weight],
    fontSize,
    color: sub.color,
    textShadow: EDGE_SHADOWS[sub.edge],
    WebkitTextStroke: useVectorStroke ? "0.14em rgba(5, 8, 14, 0.94)" : undefined,
    paintOrder: useVectorStroke ? "stroke fill" : undefined,
    backgroundColor,
    backdropFilter,
    WebkitBackdropFilter: backdropFilter,
    border,
    lineHeight: 1.32,
    letterSpacing: "0.005em",
    textWrap: "balance",
    padding: alpha > 0.01 ? "0.22em 0.58em" : "0.04em 0.2em",
    borderRadius: alpha > 0.01 ? "10px" : "4px",
  };
}

interface PlayerSettingsStore extends PlayerSettingsData {
  setSubtitles: (patch: Partial<SubtitleSettings>) => void;
  applySubtitlePreset: (presetId: string) => void;
  setPlayback: (patch: Partial<PlaybackSettings>) => void;
  setStreaming: (patch: Partial<StreamingSettings>) => void;
  setDownloads: (patch: Partial<DownloadSettings>) => void;
  setPerformance: (patch: Partial<PerformanceSettings>) => void;
  importSettings: (raw: unknown) => void;
  resetAll: () => void;
}

const usePlayerSettings = create<PlayerSettingsStore>()(
  persist(
    (set) => ({
      ...PLAYER_SETTINGS_DEFAULTS,
      setSubtitles: (patch) =>
        set((state) => ({
          subtitles: sanitizePlayerSettings({ ...state, subtitles: { ...state.subtitles, ...patch } }).subtitles,
        })),
      applySubtitlePreset: (presetId) => {
        const preset = SUBTITLE_PRESETS.find((p) => p.id === presetId);
        if (!preset) return;
        set((state) => ({
          subtitles: sanitizePlayerSettings({
            ...state,
            subtitles: { ...state.subtitles, ...preset.values },
          }).subtitles,
        }));
      },
      setPlayback: (patch) =>
        set((state) => ({
          playback: sanitizePlayerSettings({ ...state, playback: { ...state.playback, ...patch } }).playback,
        })),
      setStreaming: (patch) =>
        set((state) => ({
          streaming: sanitizePlayerSettings({ ...state, streaming: { ...state.streaming, ...patch } }).streaming,
        })),
      setDownloads: (patch) =>
        set((state) => ({
          downloads: sanitizePlayerSettings({ ...state, downloads: { ...state.downloads, ...patch } }).downloads,
        })),
      setPerformance: (patch) =>
        set((state) => ({
          performance: sanitizePlayerSettings({ ...state, performance: { ...state.performance, ...patch } }).performance,
        })),
      importSettings: (raw) => set(sanitizePlayerSettings(raw)),
      resetAll: () => set(PLAYER_SETTINGS_DEFAULTS),
    }),
    {
      storage: deviceJSONStorage(),
      name: "otaku-player-settings",
      version: 2,
      migrate: (persistedState: unknown, version: number) => {
        const clean = sanitizePlayerSettings(persistedState);
        // Upgrade unmodified v1 navy-box defaults to the crisp Anime Cinema default
        if (version < 2) {
          const s = clean.subtitles;
          if (s.font === "sans" && s.bgOpacity === 58 && s.bgColor === "navy" && s.edge === "shadow") {
            return {
              ...clean,
              subtitles: { ...PLAYER_SETTINGS_DEFAULTS.subtitles, enabledMode: s.enabledMode, offset: s.offset },
            };
          }
        }
        return clean;
      },
      merge: (saved, current) => ({
        ...current,
        ...sanitizePlayerSettings(saved),
      }),
    }
  )
);

export default usePlayerSettings;

/* ── Per-episode playback resume positions ─────────────────────────────────── */

const RESUME_KEY = "otaku-resume-positions";
const RESUME_MAX = 120;

interface ResumeMap {
  [episodeKey: string]: { t: number; at: number };
}

function readResumeMap(): ResumeMap {
  try {
    const raw = localStorage.getItem(RESUME_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as ResumeMap;
  } catch {
    return {};
  }
}

/**
 * Canonical language-agnostic resume key for an episode so switching between
 * servers or SUB <-> DUB continues from the exact same timestamp.
 */
export function episodeResumeKey(catalogId: string, ep: number): string {
  return `${catalogId}:${ep}`;
}

export function getResumeTime(episodeKey: string): number {
  const map = readResumeMap();
  const candidates = [
    map[episodeKey],
    map[`${episodeKey}:sub`],
    map[`${episodeKey}:dub`],
  ].filter(
    (entry): entry is { t: number; at: number } =>
      Boolean(entry && typeof entry.t === "number" && Number.isFinite(entry.t) && entry.t >= 5)
  );
  if (candidates.length === 0) return 0;
  // Prefer the direct canonical entry if present, otherwise the most recently updated legacy track.
  if (map[episodeKey] && map[episodeKey].t >= 5) return map[episodeKey].t;
  candidates.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return candidates[0].t;
}

export function saveResumeTime(episodeKey: string, seconds: number, duration: number): void {
  if (!episodeKey || !Number.isFinite(seconds) || !Number.isFinite(duration) || duration < 30) return;
  try {
    const map = readResumeMap();
    // Clear resume once within the final 6% or 25s of the episode so re-watching starts fresh.
    if (seconds < 5 || duration - seconds < Math.min(25, duration * 0.06)) {
      delete map[episodeKey];
      delete map[`${episodeKey}:sub`];
      delete map[`${episodeKey}:dub`];
    } else {
      map[episodeKey] = { t: Math.floor(seconds), at: Date.now() };
      const keys = Object.keys(map);
      if (keys.length > RESUME_MAX) {
        keys
          .sort((a, b) => (map[a]?.at ?? 0) - (map[b]?.at ?? 0))
          .slice(0, keys.length - RESUME_MAX)
          .forEach((k) => delete map[k]);
      }
    }
    localStorage.setItem(RESUME_KEY, JSON.stringify(map));
  } catch {
    /* ignore quota errors */
  }
}

export function clearAllResumeTimes(): void {
  try {
    localStorage.removeItem(RESUME_KEY);
  } catch {
    /* ignore */
  }
}
