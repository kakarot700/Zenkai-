import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { BsArrowCounterclockwise, BsGear, BsImage, BsTrash, BsUpload, BsX } from "react-icons/bs";
import useFocusTrap from "@/hooks/useFocusTrap";
import useGlassPreferences, { WALLPAPER_OPTIONS } from "@/lib/glassPreferences";
import {
  clearCustomWallpaper,
  getCachedCustomWallpaperUrl,
  loadCustomWallpaper,
  saveCustomWallpaperFile,
  subscribeCustomWallpaper,
} from "@/lib/customWallpaper";
import { supportsBackdropRefraction } from "@/lib/liquidOptics";
import useToasts from "@/lib/toast";
import Logo from "@/components/Logo";

const solidMaterialQuery = "(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)";
const readSolidPreference = () => window.matchMedia(solidMaterialQuery).matches;
const subscribeToSolidPreference = (onChange: () => void) => {
  const media = window.matchMedia(solidMaterialQuery);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
};

export default function GlassSettings({ onClose }: { onClose: () => void }) {
  const {
    tint,
    optics,
    wallpaper,
    customWallpaperActive,
    customWallpaperName,
    customWallpaperDim,
    setTint,
    setOptics,
    setWallpaper,
    setCustomWallpaperActive,
    setCustomWallpaperDim,
    reset,
  } = useGlassPreferences();
  const push = useToasts((s) => s.push);
  const rangeId = useId();
  const dimId = useId();
  const titleId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  const refractive = supportsBackdropRefraction();
  const preferSolidMaterials = useSyncExternalStore(subscribeToSolidPreference, readSolidPreference, () => false);
  const liveOptics = refractive && optics && !preferSolidMaterials;

  const [photoUrl, setPhotoUrl] = useState<string | null>(getCachedCustomWallpaperUrl);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    const unsub = subscribeCustomWallpaper((url) => setPhotoUrl(url));
    if (!getCachedCustomWallpaperUrl()) {
      void loadCustomWallpaper().then((url) => {
        if (url) setPhotoUrl(url);
      });
    }
    return unsub;
  }, []);

  const handlePhotoUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploading(true);
    try {
      const saved = await saveCustomWallpaperFile(file);
      setCustomWallpaperActive(true, saved.label);
      push("Wallpaper updated", "success", { detail: saved.label });
    } catch (err) {
      push("Couldn't set wallpaper", "error", {
        detail: err instanceof Error ? err.message : "Try another image.",
      });
    } finally {
      setUploading(false);
    }
  };

  const handleRemovePhoto = async () => {
    await clearCustomWallpaper();
    setCustomWallpaperActive(false, null);
    push("Custom wallpaper removed", "info");
  };

  const handleReset = async () => {
    await clearCustomWallpaper();
    reset();
  };

  return (
    <div ref={trapRef} role="dialog" aria-labelledby={titleId} tabIndex={-1}
      className="glass-strong liquid-light liquid-popover glass-settings absolute right-0 top-[calc(100%+14px)] z-50 outline-none">
      <header className="flex shrink-0 items-start justify-between gap-3">
        <div>
          <p className="glass-settings__eyebrow">Make it yours</p>
          <h2 id={titleId} className="glass-settings__title">Liquid Glass</h2>
        </div>
        <button type="button" onClick={onClose} aria-label="Close appearance settings"
          className="press -mr-1 -mt-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.045] text-[var(--ink-soft)] transition hover:bg-white/10">
          <BsX size={21} />
        </button>
      </header>
      <div className="liquid-surface-scroll">
        <p className="glass-settings__description">A little more clarity. A little more depth.<br />Find the material that feels right to you.</p>

        <div className="mb-5 mt-6">
          <div className="flex items-center justify-between">
            <label htmlFor={rangeId} className="glass-settings__row-label">Appearance</label>
            <output htmlFor={rangeId} className="tnum text-[11px] text-[var(--ink-faint)]">{tint}% tinted</output>
          </div>
          <input id={rangeId} type="range" min={0} max={100} step={1} value={tint}
            aria-valuetext={`${tint} percent tinted`}
            onChange={(event) => setTint(Number(event.target.value))} className="glass-settings__range" />
          <div className="glass-settings__labels"><span>Ultra clear</span><span>Fully tinted</span></div>
        </div>

        <div className="glass-settings__row">
          <div>
            <p id={`${rangeId}-optics`} className="glass-settings__row-label">Optical refraction</p>
            <p className="glass-settings__row-meta">{preferSolidMaterials ? "System accessibility overrides optics" : refractive ? "Light bends at the edges" : "Layered fallback in this browser"}</p>
          </div>
          <button type="button" role="switch" aria-labelledby={`${rangeId}-optics`}
            aria-checked={liveOptics} disabled={!refractive || preferSolidMaterials} onClick={() => setOptics(!optics)}
            className="liquid-switch disabled:cursor-not-allowed disabled:opacity-50">
            <span className="liquid-switch__thumb" />
          </button>
        </div>

        <div className="border-t border-white/12 pt-4">
          <p className="glass-settings__row-label">Backdrop &amp; logo edition</p>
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
                <span className={`glass-wallpaper-choice__preview glass-wallpaper-choice__preview--${choice.id} relative flex items-center justify-center`}>
                  <Logo wallpaperOverride={choice.id} className="h-7 w-7 shadow-md" />
                </span>
                <span>{choice.label}</span>
              </button>
            ))}
          </div>
          <p className="mt-2.5 text-[11px] leading-relaxed text-[var(--ink-soft)]">Each backdrop switches both your wallpaper and Zenkai&apos;s bespoke 3D emblem.</p>
        </div>

        {/* ── Custom Photo Wallpaper ── */}
        <div className="mt-4 border-t border-white/12 pt-4">
          <div className="flex items-center justify-between gap-2">
            <p className="glass-settings__row-label">Your photo wallpaper</p>
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
              className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.11] px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-white/[0.18] disabled:opacity-60"
            >
              <BsUpload size={11} />
              {uploading ? "Saving…" : photoUrl ? "Change photo" : "Upload photo"}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              aria-label="Upload custom wallpaper photo"
              onChange={(e) => void handlePhotoUpload(e)}
              className="hidden"
            />
          </div>

          {photoUrl ? (
            <div className="mt-2.5 space-y-2.5">
              <div className="flex items-center gap-2.5 rounded-[14px] bg-white/[0.06] p-2 ring-1 ring-white/10">
                <button
                  type="button"
                  onClick={() => setCustomWallpaperActive(true)}
                  aria-pressed={customWallpaperActive}
                  className={`relative h-11 w-16 shrink-0 overflow-hidden rounded-[9px] ring-2 transition ${
                    customWallpaperActive ? "ring-[#7eb8ff]" : "ring-white/15 opacity-75 hover:opacity-100"
                  }`}
                >
                  <img src={photoUrl} alt="Custom wallpaper preview" className="h-full w-full object-cover" />
                </button>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12px] font-semibold text-[var(--ink)]">
                    {customWallpaperName || "Custom photo"}
                  </p>
                  <p className="text-[10.5px] text-[var(--ink-faint)]">
                    {customWallpaperActive ? "Active on main page" : "Tap thumbnail to apply"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRemovePhoto()}
                  aria-label="Remove custom wallpaper"
                  title="Remove custom wallpaper"
                  className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/[0.06] text-[var(--ink-soft)] transition hover:bg-white/14 hover:text-white"
                >
                  <BsTrash size={12} />
                </button>
              </div>

              {customWallpaperActive && (
                <div>
                  <div className="flex items-center justify-between">
                    <label htmlFor={dimId} className="text-[11px] font-medium text-[var(--ink-soft)]">
                      Photo dimming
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
              Choose any photo from your device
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
          <p><span className={`mr-1 inline-block h-1.5 w-1.5 rounded-full ${liveOptics ? "bg-[#478c83]" : "bg-[#8194a8]"}`} />
            {preferSolidMaterials ? "System accessibility preference honored" : liveOptics ? "Live backdrop refraction" : "Layered glass material"}<br />Saved on this device. Respects system accessibility.</p>
          <button type="button" onClick={() => void handleReset()} aria-label="Reset material settings" title="Reset material settings"
            className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.04] text-[var(--ink-soft)] hover:bg-white/[0.08]">
            <BsArrowCounterclockwise size={13} />
          </button>
        </footer>
      </div>
    </div>
  );
}
