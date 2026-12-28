// ─────────────────────────────────────────────────────────────
//  Shared Type-Only Player Definitions
//
//  Kept strictly type-only so lazy-loaded player overlays and menus
//  (`PlayerMenus`, `PlayerStatsOverlay`, `PlayerShortcutsModal`) can
//  share contracts with `NativePlayer` and `PlayerTimeline` without
//  introducing eager runtime imports across chunk boundaries.
// ─────────────────────────────────────────────────────────────

export type ActiveMenu = null | "cc" | "audio" | "quality" | "speed" | "servers" | "tools" | "chapters";
export type VideoFitMode = "contain" | "cover" | "fill";
export type SleepTimerOption = "off" | "ep" | 15 | 30 | 60;
export type CinemaColorProfile = "standard" | "vivid" | "cinema" | "night";

export interface AbLoopState {
  a: number | null;
  b: number | null;
}

export interface QualityLevelOption {
  index: number;
  height: number;
  bitrate: number;
  label: string;
}

export interface HlsTelemetrySnapshot {
  throughRelay: boolean;
  lastFragLoadMs: number | null;
  lastFragTtfbMs: number | null;
  isProgressive: boolean;
}
