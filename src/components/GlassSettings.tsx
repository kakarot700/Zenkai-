import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  BsArrowCounterclockwise,
  BsCheck2,
  BsGear,
  BsImage,
  BsPlus,
  BsX,
} from "react-icons/bs";
import useFocusTrap from "@/hooks/useFocusTrap";
import { useResolvedGraphicsState } from "@/hooks/useGraphicsState";
import useGlassPreferences, { WALLPAPER_OPTIONS } from "@/lib/glassPreferences";
import usePlayerSettings from "@/lib/playerSettings";
import type { GraphicsTier, GraphicsTierPreference } from "@/lib/graphicsTier";
import {
  MAX_CUSTOM_WALLPAPERS,
  canAddCustomWallpaper,
  clearCustomWallpaper,
  getCachedCustomWallpapers,
  loadCustomWallpapers,
  remainingWallpaperSlots,
  removeCustomWallpaper,
  resolveActiveWallpaper,
  saveCustomWallpaperFile,
  subscribeCustomWallpapers,
  type CustomWallpaperItem,
} from "@/lib/customWallpaper";
import useToasts from "@/lib/toast";

const TIER_CHOICES: readonly { id: GraphicsTierPreference; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "full", label: "Full" },
  { id: "balanced", label: "Balanced" },
  { id: "lite", label: "Lite" },
] as const;

const TIER_LABELS: Record<GraphicsTier, string> = {
  full: "Full",
  balanced: "Balanced",
  lite: "Lite",
};

export default function GlassSettings({ onClose }: { onClose: () => void }) {
  const {
    tint,
    optics,
    wallpaper,
    customWallpaperActive,
    customWallpaperId,
    customWallpaperDim,
    setTint,
    setOptics,
    setWallpaper,
    setCustomWallpaperActive,
    setCustomWallpaperDim,
    reset,
  } = useGlassPreferences();
  const performance = usePlayerSettings((s) => s.performance);
  const setPerformance = usePlayerSettings((s) => s.setPerformance);
  const graphics = useResolvedGraphicsState();
  const push = useToasts((s) => s.push);
  const rangeId = useId();
  const dimId = useId();
  const titleId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  const refractive = graphics.supportsRefraction;
  const preferSolidMaterials = graphics.solidAccessibility;
  const liveOptics = graphics.opticsActive;
  const selectedTierPref: GraphicsTierPreference = performance.liteGlass
    ? "lite"
    : performance.graphicsTier;

  const opticsMeta = (() => {
    switch (graphics.opticsInactiveReason) {
      case "accessibility":
        return "System accessibility overrides optics";
      case "lite-mode":
        return "Inactive in Lite tier (smooth CSS glass)";
      case "tier-balanced":
        return "Inactive in Balanced tier (CSS glass)";
      case "unsupported":
        return "Layered fallback in this browser";
      case "user-disabled":
        return "Turned off";
      default:
        return "Live refraction on floating chrome";
    }
  })();

  const footnoteStatus = (() => {
    if (preferSolidMaterials) return "System accessibility preference honored";
    if (liveOptics) return "Live chrome refraction · Full tier";
    if (graphics.liteActive) return "Smooth Liquid Glass · Lite tier";
    if (graphics.tier === "balanced") return "Layered CSS glass · Balanced tier";
    return "Layered glass material";
  })();

  const handleSelectTier = (choice: GraphicsTierPreference) => {
    setPerformance({
      graphicsTier: choice,
      liteGlass: choice === "lite",
    });
  };

  const [photos, setPhotos] = useState<CustomWallpaperItem[]>(getCachedCustomWallpapers);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    const unsub = subscribeCustomWallpapers((items) => setPhotos(items));
    void loadCustomWallpapers().then((items) => setPhotos(items));
    return unsub;
  }, []);

  const activePhoto = resolveActiveWallpaper(photos, customWallpaperId);
  const canAddMore = canAddCustomWallpaper(photos.length, MAX_CUSTOM_WALLPAPERS);

  const handlePhotoUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length) return;

    const slots = remainingWallpaperSlots(photos.length, MAX_CUSTOM_WALLPAPERS);
    if (slots <= 0) {
      push(`Maximum ${MAX_CUSTOM_WALLPAPERS} custom photos reached`, "info", {
        detail: "Remove one to upload another.",
      });
      return;
    }

    const toProcess = files.slice(0, slots);
    setUploading(true);
    let lastSaved: CustomWallpaperItem | null = null;
    try {
      for (const file of toProcess) {
        lastSaved = await saveCustomWallpaperFile(file);
      }
      if (lastSaved) {
        setCustomWallpaperActive(true, lastSaved.label, lastSaved.id);
        push(
          toProcess.length > 1
            ? `Added ${toProcess.length} custom wallpapers`
            : "Wallpaper updated",
          "success",
          { detail: lastSaved.label }
        );
      }
      if (files.length > slots) {
        push(`Saved first ${slots} photo${slots === 1 ? "" : "s"} (max ${MAX_CUSTOM_WALLPAPERS})`, "info");
      }
    } catch (err) {
      push("Couldn't set wallpaper", "error", {
        detail: err instanceof Error ? err.message : "Try another image.",
      });
    } finally {
      setUploading(false);
    }
  };

  const handleSelectPhoto = (item: CustomWallpaperItem) => {
    setCustomWallpaperActive(true, item.label, item.id);
  };

  const handleRemovePhoto = async (item: CustomWallpaperItem) => {
    const remaining = await removeCustomWallpaper(item.id);
    if (remaining.length === 0) {
      setCustomWallpaperActive(false, null, null);
    } else if (customWallpaperId === item.id || activePhoto?.id === item.id) {
      const next = remaining[0];
      setCustomWallpaperActive(customWallpaperActive, next.label, next.id);
    }
    push("Custom photo removed", "info");
  };

  const handleReset = async () => {
    await clearCustomWallpaper();
    reset();
    setPerformance({ graphicsTier: "auto", liteGlass: false });
  };

  return (
    <div
      ref={trapRef}
      role="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="glass-strong liquid-light liquid-popover glass-settings absolute right-0 top-[calc(100%+14px)] z-50 outline-none"
    >
      <header className="flex shrink-0 items-start justify-between gap-3">
        <div>
          <p className="glass-settings__eyebrow">Make it yours</p>
          <h2 id={titleId} className="glass-settings__title">
            Liquid Glass
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close appearance settings"
          className="press -mr-1 -mt-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.045] text-[var(--ink-soft)] transition hover:bg-white/10"
        >
          <BsX size={21} />
        </button>
      </header>
      <div className="liquid-surface-scroll">
        <p className="glass-settings__description">
          A little more clarity. A little more depth.
          <br />
          Find the material that feels right to you.
        </p>

        <div className="mb-5 mt-6">
          <div className="flex items-center justify-between">
            <label htmlFor={rangeId} className="glass-settings__row-label">
              Appearance
            </label>
            <output htmlFor={rangeId} className="tnum text-[11px] text-[var(--ink-faint)]">
              {tint === 0 ? "Ultra clear" : `${tint}% tinted`}
            </output>
          </div>
          <input
            id={rangeId}
            type="range"
            min={0}
            max={100}
            step={1}
            value={tint}
            aria-valuetext={tint === 0 ? "Ultra clear" : `${tint} percent tinted`}
            onChange={(event) => setTint(Number(event.target.value))}
            className="glass-settings__range"
          />
          <div className="glass-settings__labels">
            <span>Ultra clear</span>
            <span>Fully tinted</span>
          </div>
        </div>

        <div className="border-t border-white/12 py-4">
          <div className="flex items-center justify-between gap-2">
            <p id={`${rangeId}-tier`} className="glass-settings__row-label">
              Graphics tier
            </p>
            <span className="tnum text-[10.5px] text-[var(--ink-faint)]">
              {selectedTierPref === "auto"
                ? `Auto · ${TIER_LABELS[graphics.detectedTier]}`
                : TIER_LABELS[graphics.tier]}
            </span>
          </div>
          <div
            role="group"
            aria-labelledby={`${rangeId}-tier`}
            className="mt-2.5 grid grid-cols-4 gap-1 rounded-full bg-white/[0.06] p-1 ring-1 ring-white/10"
          >
            {TIER_CHOICES.map((choice) => {
              const active = selectedTierPref === choice.id;
              return (
                <button
                  key={choice.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleSelectTier(choice.id)}
                  className={`press rounded-full px-2 py-1.5 text-[11px] font-semibold transition ${
                    active
                      ? "bg-[#7eb8ff]/25 text-white ring-1 ring-[#7eb8ff]/50"
                      : "text-[var(--ink-soft)] hover:bg-white/[0.06] hover:text-white"
                  }`}
                >
                  {choice.label}
                </button>
              );
            })}
          </div>
          <p className="glass-settings__row-meta">
            {graphics.liteActive
              ? "Real sub-res backdrop blur · optics off"
              : graphics.tier === "balanced"
                ? "CSS layered glass without SVG optics"
                : "Chrome-only live refraction on desktop"}
          </p>
        </div>

        <div className="glass-settings__row">
          <div>
            <p id={`${rangeId}-optics`} className="glass-settings__row-label">
              Optical refraction
            </p>
            <p className="glass-settings__row-meta">{opticsMeta}</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-labelledby={`${rangeId}-optics`}
            aria-checked={liveOptics}
            disabled={!refractive || preferSolidMaterials || graphics.tier !== "full"}
            onClick={() => setOptics(!optics)}
            className="liquid-switch disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="liquid-switch__thumb" />
          </button>
        </div>

        <div className="border-t border-white/12 pt-4">
          <p className="glass-settings__row-label">Backdrop</p>
          <div className="glass-settings__wallpapers">
            {WALLPAPER_OPTIONS.map((choice) => (
              <button
                key={choice.id}
                type="button"
                className="glass-wallpaper-choice"
                aria-pressed={!customWallpaperActive && wallpaper === choice.id}
                title={choice.tagline}
                onClick={() => setWallpaper(choice.id)}
              >
                <span
                  className={`glass-wallpaper-choice__preview glass-wallpaper-choice__preview--${choice.id} block`}
                  aria-hidden="true"
                />
                <span>{choice.label}</span>
              </button>
            ))}
          </div>
          <p className="mt-2.5 text-[11px] leading-relaxed text-[var(--ink-soft)]">
            Switches the ambient gradient backdrop behind Liquid Glass.
          </p>
        </div>

        {/* ── Custom Photo Wallpapers (up to 5) ── */}
        <div className="mt-4 border-t border-white/12 pt-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="glass-settings__row-label">Your photo wallpapers</p>
              <p className="tnum text-[10.5px] text-[var(--ink-faint)]">
                {photos.length} / {MAX_CUSTOM_WALLPAPERS} saved
              </p>
            </div>
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={uploading || !canAddMore}
              className="press inline-flex items-center gap-1 rounded-full bg-white/[0.11] px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-white/[0.18] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <BsPlus size={14} />
              {uploading ? "Saving…" : canAddMore ? "Add photo" : "Limit 5/5"}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              multiple
              aria-label="Upload custom wallpaper photos"
              onChange={(e) => void handlePhotoUpload(e)}
              className="hidden"
            />
          </div>

          {photos.length > 0 ? (
            <div className="mt-3 space-y-3">
              <div className="grid grid-cols-5 gap-1.5">
                {photos.map((item) => {
                  const selected = customWallpaperActive && activePhoto?.id === item.id;
                  return (
                    <div key={item.id} className="group relative">
                      <button
                        type="button"
                        onClick={() => handleSelectPhoto(item)}
                        aria-label={`Use wallpaper ${item.label}`}
                        aria-pressed={selected}
                        title={item.label}
                        className={`relative block aspect-[4/5] w-full overflow-hidden rounded-[10px] ring-2 transition ${
                          selected
                            ? "ring-[#7eb8ff]"
                            : "ring-white/15 opacity-80 hover:opacity-100"
                        }`}
                      >
                        <img
                          src={item.url}
                          alt={item.label}
                          className="h-full w-full object-cover"
                          decoding="async" />
                        {selected && (
                          <span
                            aria-hidden="true"
                            className="absolute bottom-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-[#7eb8ff] text-[#051829] shadow"
                          >
                            <BsCheck2 size={11} />
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRemovePhoto(item)}
                        aria-label={`Remove ${item.label}`}
                        title={`Remove ${item.label}`}
                        className="press absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full bg-black/80 text-white/90 ring-1 ring-white/25 transition hover:bg-black"
                      >
                        <BsX size={13} />
                      </button>
                    </div>
                  );
                })}
                {canAddMore && (
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    disabled={uploading}
                    aria-label="Add another custom wallpaper"
                    className="press flex aspect-[4/5] w-full items-center justify-center rounded-[10px] border border-dashed border-white/25 bg-white/[0.04] text-[var(--ink-soft)] transition hover:border-white/45 hover:bg-white/[0.09] hover:text-white"
                  >
                    <BsPlus size={18} />
                  </button>
                )}
              </div>

              {customWallpaperActive && activePhoto && (
                <div>
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor={dimId}
                      className="truncate pr-2 text-[11px] font-medium text-[var(--ink-soft)]"
                    >
                      {activePhoto.label} · Dimming
                    </label>
                    <output htmlFor={dimId} className="tnum text-[10.5px] text-[var(--ink-faint)]">
                      {customWallpaperDim}%
                    </output>
                  </div>
                  <input
                    id={dimId}
                    type="range"
                    min={0}
                    max={75}
                    step={5}
                    value={customWallpaperDim}
                    aria-label="Custom wallpaper dimming"
                    onChange={(e) => setCustomWallpaperDim(Number(e.target.value))}
                    className="glass-settings__range"
                  />
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
              className="press mt-2.5 flex w-full items-center justify-center gap-2 rounded-[14px] border border-dashed border-white/20 bg-white/[0.04] px-3 py-3 text-[11.5px] font-medium text-[var(--ink-soft)] transition hover:border-white/35 hover:bg-white/[0.08] hover:text-white"
            >
              <BsImage size={14} className="text-[var(--accent)]" />
              Upload up to {MAX_CUSTOM_WALLPAPERS} photos from your device
            </button>
          )}
        </div>

        <Link
          to="/settings"
          onClick={onClose}
          className="press mt-4 flex w-full items-center justify-between rounded-[14px] bg-white/[0.06] px-3.5 py-2.5 text-[12.5px] font-semibold text-[var(--ink)] transition hover:bg-white/[0.12]"
        >
          <span className="flex items-center gap-2">
            <BsGear size={13} className="text-[var(--accent)]" />
            All settings & Subtitle Studio
          </span>
          <span className="text-[var(--ink-faint)]">→</span>
        </Link>

        <footer className="glass-settings__footnote flex items-start justify-between gap-4">
          <p>
            <span
              className={`mr-1 inline-block h-1.5 w-1.5 rounded-full ${
                liveOptics ? "bg-[#478c83]" : "bg-[#8194a8]"
              }`}
            />
            {footnoteStatus}
            <br />
            Saved on this device. Respects system accessibility.
          </p>
          <button
            type="button"
            onClick={() => void handleReset()}
            aria-label="Reset material settings"
            title="Reset material settings"
            className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.04] text-[var(--ink-soft)] hover:bg-white/[0.08]"
          >
            <BsArrowCounterclockwise size={13} />
          </button>
        </footer>
      </div>
    </div>
  );
}
