// ─────────────────────────────────────────────────────────────
//  Player, Subtitle Studio, Streaming, Download & Performance preferences.
//
//  Persisted locally via Zustand + deviceJSONStorage with strict sanitization
//  so imported or stale storage payloads can never corrupt state.
// ─────────────────────────────────────────────────────────────

import type { CSSProperties } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createBufferedJsonStore } from "@/lib/bufferedStorage";
import { deviceJSONStorage } from "@/lib/deviceStorage";
import type { GraphicsTierPreference } from "@/lib/graphicsTier";
import type { HyperResIntentPreset } from "@/lib/anime4kPresets";

const HYPER_RES_MAP: Record<string, HyperResIntentPreset> = {
  auto: "auto",
  crisp: "crisp",
  "classic-90s": "classic-90s",
  cam: "cam",
  off: "off",
  fast: "auto",
  balanced: "auto",
  hq: "crisp",
  ultra: "crisp",
  "cam-restore": "cam",
};
const normalizeHyperResPreset = (v: unknown): HyperResIntentPreset | null =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(HYPER_RES_MAP, v)
    ? HYPER_RES_MAP[v]
    : null;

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
  /** Timing offset in seconds: -30..30 (0.05s steps) */
  offset: number;
  /** Opt-in scene-adaptive subtle contrast enhancement (defaults to false). */
  adaptiveContrast: boolean;
}

export interface PlaybackSettings {
  defaultLang: "sub" | "dub";
  defaultSpeed: number;
  preferredQuality: QualityCap;
  autoSkipIntro: boolean;
  autoSkipOutro: boolean;
  autoSkipRecap: boolean;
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
  /** Explicit user graphics tier override; "auto" follows hardware detection. */
  graphicsTier: GraphicsTierPreference;
  /** Subtle hardware-accelerated cinema ambient glow behind the player frame. */
  ambientGlow: boolean;
  /** ITU-R BT.1702 photosensitive flash attenuation guard. */
  flashGuard: boolean;
  /** Spoiler-free anonymized timeline hype heatmap curve. */
  hypeHeatmap: boolean;
  /** Global HyperRes-2× intent preset (Layer 2 of 3-layer persistence). */
  hyperResPreset: HyperResIntentPreset;
  /** Per-anime HyperRes-2× intent preset overrides (Layer 1 of 3-layer persistence). */
  hyperResPerAnime: Record<string, HyperResIntentPreset>;
}

export interface AudioMasteringPrefs {
  /** 85 Hz high-pass filter + 2.8 kHz (+3.5 dB) vocal clarity boost. */
  dialogueClarity: boolean;
  /** Tight dynamic range compressor + soft-clipping ceiling for late-night listening. */
  lateNightLimiter: boolean;
  /** Subtle L/R 0.3 ms delayed low-pass headphone crossfeed matrix. */
  spatialCrossfeed: boolean;
}

export interface PlayerSettingsData {
  subtitles: SubtitleSettings;
  playback: PlaybackSettings;
  streaming: StreamingSettings;
  downloads: DownloadSettings;
  performance: PerformanceSettings;
  audio: AudioMasteringPrefs;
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
    adaptiveContrast: false,
  },
  playback: {
    defaultLang: "sub",
    defaultSpeed: 1,
    preferredQuality: "auto",
    autoSkipIntro: false,
    autoSkipOutro: false,
    autoSkipRecap: false,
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
    graphicsTier: "auto",
    ambientGlow: true,
    flashGuard: true,
    hypeHeatmap: true,
    hyperResPreset: "off",
    hyperResPerAnime: {},
  },
  audio: {
    dialogueClarity: false,
    lateNightLimiter: false,
    spatialCrossfeed: false,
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

export const SUBTITLE_OFFSET_MIN = -30;
export const SUBTITLE_OFFSET_MAX = 30;
export const SUBTITLE_OFFSET_STEP = 0.05;

export function clampSubtitleOffset(value: unknown, fallback = 0): number {
  const clamped = clampNum(value, SUBTITLE_OFFSET_MIN, SUBTITLE_OFFSET_MAX, fallback);
  const rounded = Math.round(clamped * 20) / 20;
  return rounded === 0 ? 0 : rounded;
}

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
  const aud =
    src.audio && typeof src.audio === "object" && !Array.isArray(src.audio)
      ? (src.audio as Record<string, unknown>)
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
      offset: clampSubtitleOffset(sub.offset, d.subtitles.offset),
      adaptiveContrast:
        typeof sub.adaptiveContrast === "boolean" ? sub.adaptiveContrast : d.subtitles.adaptiveContrast,
    },
    playback: {
      defaultLang: pickOne(pb.defaultLang, ["sub", "dub"] as const, d.playback.defaultLang),
      defaultSpeed: pickOne(pb.defaultSpeed, [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const, d.playback.defaultSpeed),
      preferredQuality: pickOne(pb.preferredQuality, ["auto", 1080, 720, 480, 360] as const, d.playback.preferredQuality),
      autoSkipIntro: typeof pb.autoSkipIntro === "boolean" ? pb.autoSkipIntro : d.playback.autoSkipIntro,
      autoSkipOutro: typeof pb.autoSkipOutro === "boolean" ? pb.autoSkipOutro : d.playback.autoSkipOutro,
      autoSkipRecap: typeof pb.autoSkipRecap === "boolean" ? pb.autoSkipRecap : d.playback.autoSkipRecap,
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
      graphicsTier: pickOne(
        perf.graphicsTier,
        ["auto", "full", "balanced", "lite"] as const,
        d.performance.graphicsTier
      ),
      ambientGlow: typeof perf.ambientGlow === "boolean" ? perf.ambientGlow : d.performance.ambientGlow,
      flashGuard: typeof perf.flashGuard === "boolean" ? perf.flashGuard : d.performance.flashGuard,
      hypeHeatmap: typeof perf.hypeHeatmap === "boolean" ? perf.hypeHeatmap : d.performance.hypeHeatmap,
      hyperResPreset: normalizeHyperResPreset(perf.hyperResPreset) ?? d.performance.hyperResPreset,
      hyperResPerAnime: (() => {
        const out: Record<string, HyperResIntentPreset> = {};
        if (perf.hyperResPerAnime && typeof perf.hyperResPerAnime === "object" && !Array.isArray(perf.hyperResPerAnime)) {
          const entries = Object.entries(perf.hyperResPerAnime as Record<string, unknown>).slice(0, 120);
          for (const [animeId, val] of entries) {
            const key = animeId.trim();
            const normalized = normalizeHyperResPreset(val);
            if (key && normalized) {
              out[key] = normalized;
            }
          }
        }
        return out;
      })(),
    },
    audio: {
      dialogueClarity:
        typeof aud.dialogueClarity === "boolean" ? aud.dialogueClarity : d.audio.dialogueClarity,
      lateNightLimiter:
        typeof aud.lateNightLimiter === "boolean" ? aud.lateNightLimiter : d.audio.lateNightLimiter,
      spatialCrossfeed:
        typeof aud.spatialCrossfeed === "boolean" ? aud.spatialCrossfeed : d.audio.spatialCrossfeed,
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

export function isGlassSubtitlePreset(sub: SubtitleSettings): boolean {
  return sub.bgColor === "glass" && sub.bgOpacity > 1;
}

export function isSubtitleGlassBox(sub: SubtitleSettings): boolean {
  return isGlassSubtitlePreset(sub);
}

const CINEMA_FALLBACK_SHADOW =
  "-1.5px -1.5px 0 rgba(5, 8, 14, 0.96), 1.5px -1.5px 0 rgba(5, 8, 14, 0.96), -1.5px 1.5px 0 rgba(5, 8, 14, 0.96), 1.5px 1.5px 0 rgba(5, 8, 14, 0.96), 0 -1.5px 0 rgba(5, 8, 14, 0.96), 0 1.5px 0 rgba(5, 8, 14, 0.96), -1.5px 0 0 rgba(5, 8, 14, 0.96), 1.5px 0 0 rgba(5, 8, 14, 0.96), 0 2px 6px rgba(0, 0, 0, 0.92), 0 0 14px rgba(0, 0, 0, 0.55)";

function supportsPaintOrderStrokeFill(): boolean {
  return (
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("paint-order", "stroke fill")
  );
}

export function subtitleBoxStyle(
  sub: SubtitleSettings,
  compact = false,
  containerWidth?: number
): CSSProperties {
  const alpha = sub.bgOpacity / 100;
  const isGlass = isGlassSubtitlePreset(sub);
  let backgroundColor: string | undefined = "transparent";
  let subtitleGlassAlpha: string | undefined;

  if (alpha > 0.01) {
    if (sub.bgColor === "black") {
      backgroundColor = `rgba(6, 8, 12, ${alpha.toFixed(2)})`;
    } else if (sub.bgColor === "navy") {
      backgroundColor = `rgba(18, 25, 44, ${alpha.toFixed(2)})`;
    } else if (isGlass) {
      backgroundColor = undefined;
      subtitleGlassAlpha = (alpha * 0.82).toFixed(2);
    }
  }

  const scale = sub.size / 100;
  const hasWidth = typeof containerWidth === "number" && Number.isFinite(containerWidth) && containerWidth > 0;
  let computedPx: number;
  if (compact) {
    const minPx = Math.round(14 * scale);
    const maxPx = Math.round(23 * scale);
    const viewportWidth =
      hasWidth
        ? containerWidth
        : typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0
          ? window.innerWidth
          : 0;
    const preferred = viewportWidth > 0 ? viewportWidth * 0.021 * scale : 18 * scale;
    computedPx = Math.round(Math.min(maxPx, Math.max(minPx, preferred)));
  } else {
    const minPx = Math.round(13 * scale);
    const maxPx = Math.round(38 * scale);
    // Scale proportionally to the measured video player width so subtitles look
    // consistent across older Android WebViews, Safari, desktop & 4K fullscreen.
    const preferred = hasWidth ? containerWidth * 0.0315 * scale : 22 * scale;
    computedPx = Math.round(Math.min(maxPx, Math.max(minPx, preferred)));
  }
  const fontSize = `${computedPx}px`;

  const useVectorStroke = sub.edge === "cinema" && supportsPaintOrderStrokeFill();
  const textShadow =
    sub.edge === "cinema" && !useVectorStroke ? CINEMA_FALLBACK_SHADOW : EDGE_SHADOWS[sub.edge];

  const style: CSSProperties & { "--subtitle-glass-alpha"?: string } = {
    fontFamily: FONT_FAMILIES[sub.font],
    fontWeight: FONT_WEIGHTS[sub.weight],
    fontSize,
    color: sub.color,
    textShadow,
    WebkitTextStroke: useVectorStroke ? "0.14em rgba(5, 8, 14, 0.94)" : undefined,
    paintOrder: useVectorStroke ? "stroke fill" : undefined,
    backgroundColor,
    lineHeight: 1.32,
    letterSpacing: "0.005em",
    textWrap: "balance",
    padding: alpha > 0.01 ? "0.22em 0.58em" : "0.04em 0.2em",
    borderRadius: alpha > 0.01 ? "10px" : "4px",
  };

  if (subtitleGlassAlpha !== undefined) {
    style["--subtitle-glass-alpha"] = subtitleGlassAlpha;
  }

  return style;
}

interface PlayerSettingsStore extends PlayerSettingsData {
  setSubtitles: (patch: Partial<SubtitleSettings>) => void;
  applySubtitlePreset: (presetId: string) => void;
  setPlayback: (patch: Partial<PlaybackSettings>) => void;
  setStreaming: (patch: Partial<StreamingSettings>) => void;
  setDownloads: (patch: Partial<DownloadSettings>) => void;
  setPerformance: (patch: Partial<PerformanceSettings>) => void;
  setAudio: (patch: Partial<AudioMasteringPrefs>) => void;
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
        set((state) => {
          const nextPerf: Partial<PerformanceSettings> = { ...state.performance, ...patch };
          // Turning liteGlass explicitly off clears a persisted "lite" tier override unless a new tier was specified.
          if (patch.liteGlass === false && patch.graphicsTier === undefined && state.performance.graphicsTier === "lite") {
            nextPerf.graphicsTier = "auto";
          }
          return {
            performance: sanitizePlayerSettings({ ...state, performance: nextPerf }).performance,
          };
        }),
      setAudio: (patch) =>
        set((state) => ({
          audio: sanitizePlayerSettings({ ...state, audio: { ...state.audio, ...patch } }).audio,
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

const resumeStore = createBufferedJsonStore<ResumeMap>({
  key: RESUME_KEY,
  write: (storage, key, map) => {
    const keys = Object.keys(map);
    if (keys.length > RESUME_MAX) {
      keys
        .sort((a, b) => (map[a]?.at ?? 0) - (map[b]?.at ?? 0))
        .slice(0, keys.length - RESUME_MAX)
        .forEach((k) => delete map[k]);
    }
    storage.setItem(key, JSON.stringify(map));
  },
});

function readResumeMap(): ResumeMap {
  return resumeStore.read();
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

export function saveResumeTime(
  episodeKey: string,
  seconds: number,
  duration: number,
  options?: { immediate?: boolean }
): void {
  if (!episodeKey || !Number.isFinite(seconds) || !Number.isFinite(duration) || duration < 30) return;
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
  resumeStore.markDirty({ immediate: options?.immediate });
}

export function flushResumeTimes(): void {
  resumeStore.flush();
}

export function clearAllResumeTimes(): void {
  resumeStore.clear();
}
