// ─────────────────────────────────────────────────────────────
//  Lazy-Loadable Zankai HyperRes-2× Super-Resolution Controls
//
//  Designed for one-line `React.lazy` integration inside player
//  menus without adding any bytes to the initial entry bundle.
// ─────────────────────────────────────────────────────────────

import { memo, useCallback, type ChangeEvent } from "react";
import {
  ANIME4K_PRESET_CONFIGS,
  HYPERRES_INTENT_PRESETS,
  clampSplitPosition,
  formatHyperResControlsStatus,
  migrateLegacyPreset,
  type Anime4KBackend,
  type Anime4KPreset,
  type HyperResIntentPreset,
  type HyperResScaleRegime,
  type LayeredPresetSource,
} from "@/lib/anime4kPresets";

export interface Anime4KControlsProps {
  preset: Anime4KPreset;
  onChangePreset: (preset: Anime4KPreset) => void;
  splitPosition: number;
  onChangeSplitPosition: (position: number) => void;
  backend: Anime4KBackend;
  recommendedPreset?: Anime4KPreset;
  tainted?: boolean;
  contextLost?: boolean;
  thermalThrottled?: boolean;
  /** Phase 4: 4× in-shader magnifier loupe toggle */
  loupeEnabled?: boolean;
  onToggleLoupe?: () => void;
  /** Phase 4: 3-layer persistence (Per-Anime override > Global > Auto AI) */
  presetSource?: LayeredPresetSource;
  hasPerAnimeOverride?: boolean;
  canSavePerAnime?: boolean;
  onTogglePerAnimeOverride?: () => void;
  /** Phase 4: Honest telemetry HUD metrics */
  srcHeight?: number;
  outHeight?: number;
  frameTimeMs?: number | null;
  drsBypassed?: boolean;
  drsScaled?: boolean;
  scaleRegime?: HyperResScaleRegime;
  effectivePreset?: Anime4KPreset;
  className?: string;
}

function backendBadgeLabel(backend: Anime4KBackend, isOff: boolean): string {
  if (isOff && backend === "noop") return "Off";
  if (backend === "webgpu") return "WebGPU";
  if (backend === "webgl2") return "WebGL2";
  if (backend === "webgl1") return "WebGL1";
  if (backend === "css") return "CSS";
  return "Off";
}

const Anime4KControls = memo(function Anime4KControls({
  preset,
  onChangePreset,
  splitPosition,
  onChangeSplitPosition,
  backend,
  recommendedPreset,
  tainted = false,
  contextLost = false,
  thermalThrottled = false,
  loupeEnabled = false,
  onToggleLoupe,
  presetSource,
  hasPerAnimeOverride = false,
  canSavePerAnime = false,
  onTogglePerAnimeOverride,
  srcHeight = 0,
  outHeight = 0,
  frameTimeMs = null,
  drsBypassed = false,
  drsScaled = false,
  scaleRegime,
  effectivePreset,
  className = "",
}: Anime4KControlsProps) {
  const normalizedPreset: HyperResIntentPreset = migrateLegacyPreset(preset);
  const clampedSplit = clampSplitPosition(splitPosition);
  const splitPercent = Math.round(clampedSplit * 100);
  const isOff = normalizedPreset === "off";
  const isCssTier = backend === "css";
  const unavailable = backend === "noop" && !isOff;
  const splitDisabled =
    unavailable || isCssTier || tainted || contextLost || isOff;
  const activeMeta = ANIME4K_PRESET_CONFIGS[normalizedPreset] ?? ANIME4K_PRESET_CONFIGS.off;
  const recommendedIntent = recommendedPreset
    ? migrateLegacyPreset(recommendedPreset)
    : undefined;

  const telemetryText =
    normalizedPreset !== "off"
      ? formatHyperResControlsStatus({
          preset: effectivePreset ?? normalizedPreset,
          backend,
          srcHeight,
          outHeight,
          frameTimeMs,
          drsBypassed,
          drsScaled,
          scaleRegime,
          tainted,
          contextLost,
        })
      : null;

  const handleSliderChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const next = Number(event.target.value) / 100;
      onChangeSplitPosition(clampSplitPosition(next));
    },
    [onChangeSplitPosition]
  );

  return (
    <section
      aria-label="Zankai HyperRes-2x Anime4K Super-Resolution Controls"
      className={`overflow-hidden rounded-2xl border border-white/12 bg-white/[0.05] p-3 text-white ${className}`}
    >
      {/* Compact Header: Title + Scope Pill + Backend Badge */}
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="truncate text-[11.5px] font-semibold uppercase tracking-[0.08em] text-white/95">
            HyperRes-2×
          </h3>
          {presetSource && (
            <span
              data-testid="hyperres-preset-source"
              className="shrink-0 rounded-full border border-white/14 bg-white/[0.07] px-1.5 py-0.5 text-[9px] font-medium leading-none text-white/75"
            >
              {presetSource === "per-anime"
                ? "This Anime"
                : presetSource === "global"
                  ? "Global"
                  : "Default"}
            </span>
          )}
        </div>
        <span
          className={`shrink-0 rounded-full border px-2 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide leading-none ${
            backend === "webgpu"
              ? "border-emerald-400/35 bg-emerald-500/15 text-emerald-200"
              : backend === "webgl2"
                ? "border-sky-400/35 bg-sky-500/15 text-sky-200"
                : backend === "webgl1"
                  ? "border-indigo-400/35 bg-indigo-500/15 text-indigo-200"
                  : backend === "css"
                    ? "border-amber-400/35 bg-amber-500/15 text-amber-200"
                    : "border-white/15 bg-white/5 text-white/60"
          }`}
        >
          {backendBadgeLabel(backend, isOff)}
        </span>
      </div>

      <p className="mb-2.5 text-[11px] leading-snug text-white/60">
        {activeMeta.description}
      </p>

      {/* Truthful Upscale Status Strip (desktop hotkey hint hidden on touch devices) */}
      {telemetryText && (
        <div
          data-testid="hyperres-telemetry-hud"
          className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.06] px-2.5 py-1.5 text-[11px] tabular-nums text-white/85"
        >
          <span className="min-w-0 truncate font-medium">{telemetryText}</span>
          <span
            data-testid="hyperres-hotkey-hint"
            className="hidden shrink-0 text-[10px] text-white/50 [@media(hover:hover)_and_(pointer:fine)]:inline"
          >
            U: cycle • C: split
          </span>
        </div>
      )}

      {/* 5 User-Facing Intent Presets — 2-column responsive grid (zero horizontal clipping) */}
      <div
        role="radiogroup"
        aria-label="HyperRes-2x quality preset"
        data-testid="hyperres-preset-group"
        className="grid grid-cols-2 gap-1.5"
      >
        {HYPERRES_INTENT_PRESETS.map((id) => {
          const meta = ANIME4K_PRESET_CONFIGS[id];
          const selected = normalizedPreset === id;
          const isRecommended = recommendedIntent === id && id !== "off";
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={selected}
              data-testid={`hyperres-preset-${id}`}
              disabled={unavailable && id !== "off"}
              onClick={() => onChangePreset(id)}
              className={`press relative flex min-w-0 w-full items-center justify-center gap-1 rounded-xl border px-2 py-2 text-center text-[11px] font-medium leading-tight transition-colors ${
                id === "off" ? "col-span-2 py-1.5" : ""
              } ${
                selected
                  ? "border-white/40 bg-white/20 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.22)]"
                  : "border-white/10 bg-white/[0.06] text-white/75 hover:bg-white/12 hover:text-white"
              } ${unavailable && id !== "off" ? "cursor-not-allowed opacity-40" : ""}`}
            >
              <span className="truncate whitespace-nowrap">{meta.label}</span>
              {isRecommended && (
                <span className="shrink-0 rounded bg-emerald-400/15 px-1 py-0.5 text-[8.5px] font-semibold uppercase tracking-wider text-emerald-300">
                  Rec
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Compact Per-Anime Scope Pin Toggle */}
      {canSavePerAnime && onTogglePerAnimeOverride && (
        <div className="mt-2.5 flex items-center justify-between gap-2 px-0.5">
          <span className="min-w-0 truncate text-[10.5px] text-white/60">
            {hasPerAnimeOverride ? "Pinned to this anime" : "Applied globally"}
          </span>
          <button
            type="button"
            data-testid="hyperres-scope-toggle"
            onClick={onTogglePerAnimeOverride}
            className={`press shrink-0 rounded-full border px-2.5 py-1 text-[10px] font-semibold transition-colors ${
              hasPerAnimeOverride
                ? "border-emerald-400/35 bg-emerald-500/15 text-emerald-200 hover:bg-white/15"
                : "border-white/15 bg-white/[0.08] text-white/85 hover:bg-white/18"
            }`}
          >
            {hasPerAnimeOverride ? "Use Global" : "Pin to Anime"}
          </button>
        </div>
      )}

      {/* Live Split-Screen Comparison & 4× Loupe Controls — clean 2×2 grid */}
      <div className="mt-3 border-t border-white/10 pt-2.5">
        <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
          <span className="font-medium text-white/80">Split Compare</span>
          <span className="truncate tabular-nums text-[10.5px] text-white/60">
            {splitPercent === 0
              ? "100% Enhanced"
              : splitPercent === 100
                ? "100% Original"
                : `${splitPercent}% / ${100 - splitPercent}%`}
          </span>
        </div>

        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={splitPercent}
          disabled={splitDisabled}
          onChange={handleSliderChange}
          aria-label="Split-screen comparison slider"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={splitPercent}
          className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-white/15 accent-white disabled:cursor-not-allowed disabled:opacity-40"
        />

        <div
          data-testid="hyperres-compare-group"
          className="mt-2 grid grid-cols-2 gap-1.5"
        >
          <button
            type="button"
            disabled={splitDisabled}
            onClick={() => onChangeSplitPosition(0)}
            className={`press min-w-0 w-full rounded-lg border px-2 py-1.5 text-center text-[10.5px] font-medium transition-colors disabled:opacity-40 ${
              !splitDisabled && splitPercent === 0
                ? "border-white/35 bg-white/18 text-white"
                : "border-white/10 bg-white/[0.06] text-white/75 hover:bg-white/14"
            }`}
          >
            <span className="block truncate whitespace-nowrap">Full Enhanced</span>
          </button>
          <button
            type="button"
            disabled={splitDisabled}
            onClick={() => onChangeSplitPosition(0.5)}
            className={`press min-w-0 w-full rounded-lg border px-2 py-1.5 text-center text-[10.5px] font-medium transition-colors disabled:opacity-40 ${
              !splitDisabled && splitPercent === 50
                ? "border-white/35 bg-white/18 text-white"
                : "border-white/10 bg-white/[0.06] text-white/75 hover:bg-white/14"
            }`}
          >
            <span className="block truncate whitespace-nowrap">50 / 50 Split</span>
          </button>
          <button
            type="button"
            disabled={splitDisabled}
            onClick={() => onChangeSplitPosition(1)}
            className={`press min-w-0 w-full rounded-lg border px-2 py-1.5 text-center text-[10.5px] font-medium transition-colors disabled:opacity-40 ${
              !splitDisabled && splitPercent === 100
                ? "border-white/35 bg-white/18 text-white"
                : "border-white/10 bg-white/[0.06] text-white/75 hover:bg-white/14"
            }`}
          >
            <span className="block truncate whitespace-nowrap">Original</span>
          </button>
          {onToggleLoupe && (
            <button
              type="button"
              data-testid="hyperres-loupe-toggle"
              aria-pressed={loupeEnabled}
              disabled={splitDisabled}
              onClick={onToggleLoupe}
              className={`press min-w-0 w-full rounded-lg border px-2 py-1.5 text-center text-[10.5px] font-semibold transition-colors disabled:opacity-40 ${
                loupeEnabled
                  ? "border-sky-400/40 bg-sky-500/18 text-sky-200"
                  : "border-white/10 bg-white/[0.06] text-white/75 hover:bg-white/14"
              }`}
            >
              <span className="block truncate whitespace-nowrap">4× Loupe</span>
            </button>
          )}
        </div>
      </div>

      {/* Graceful Degradation & Thermal Notices */}
      {thermalThrottled && (
        <p className="mt-2.5 rounded-lg border border-amber-400/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
          Device thermal governor stepped down HyperRes-2× tier to keep playback smooth.
        </p>
      )}
      {tainted && (
        <p className="mt-2.5 rounded-lg border border-amber-400/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
          Cross-origin stream detected. Escalated cleanly to pure CSS color/contrast fallback.
        </p>
      )}
      {!tainted && contextLost && (
        <p className="mt-2.5 rounded-lg border border-amber-400/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
          GPU context was lost. Waiting for recovery or running safe CSS fallback.
        </p>
      )}
      {!tainted && !contextLost && unavailable && (
        <p className="mt-2.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-[11px] text-white/65">
          WebGPU and WebGL are unavailable on this device. Native playback active.
        </p>
      )}
    </section>
  );
});

export { Anime4KControls };
export default Anime4KControls;
