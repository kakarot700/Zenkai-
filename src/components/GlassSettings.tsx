import { useId, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { BsArrowCounterclockwise, BsGear, BsX } from "react-icons/bs";
import useFocusTrap from "@/hooks/useFocusTrap";
import useGlassPreferences, { WALLPAPER_OPTIONS } from "@/lib/glassPreferences";
import { supportsBackdropRefraction } from "@/lib/liquidOptics";
import Logo from "@/components/Logo";

const solidMaterialQuery = "(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)";
const readSolidPreference = () => window.matchMedia(solidMaterialQuery).matches;
const subscribeToSolidPreference = (onChange: () => void) => {
  const media = window.matchMedia(solidMaterialQuery);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
};

export default function GlassSettings({ onClose }: { onClose: () => void }) {
  const { tint, optics, wallpaper, setTint, setOptics, setWallpaper, reset } = useGlassPreferences();
  const rangeId = useId();
  const titleId = useId();
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  const refractive = supportsBackdropRefraction();
  const preferSolidMaterials = useSyncExternalStore(subscribeToSolidPreference, readSolidPreference, () => false);
  const liveOptics = refractive && optics && !preferSolidMaterials;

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
                aria-pressed={wallpaper === choice.id}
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
          <button type="button" onClick={reset} aria-label="Reset material settings" title="Reset material settings"
            className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.04] text-[var(--ink-soft)] hover:bg-white/[0.08]">
            <BsArrowCounterclockwise size={13} />
          </button>
        </footer>
      </div>
    </div>
  );
}
