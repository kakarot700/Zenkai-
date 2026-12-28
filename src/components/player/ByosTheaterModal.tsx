// ─────────────────────────────────────────────────────────────
//  BYOS (Bring Your Own Stream / Local File) Theater Modal
//  Strictly lazy-loaded on demand to keep WatchAnime & entry
//  bundle budgets green.
// ─────────────────────────────────────────────────────────────

import { memo, useEffect, useRef, useState, type ChangeEvent } from "react";
import { BsChatSquareText, BsCloudUpload, BsFilm, BsGlobe2, BsPlug, BsX } from "react-icons/bs";
import { useOverlayFocusTrap } from "@/components/player/useOverlayFocusTrap";
import {
  createByosLocalSubtitleSelection,
  createByosLocalVideoSelection,
  validateByosStreamUrl,
  type ByosSubtitleSelection,
  type ByosVideoSelection,
} from "@/lib/byosTheater";
import {
  loadExternalAdaptersConfig,
  saveExternalAdaptersConfig,
  validateExternalAdapterUrl,
  type ExternalAdapterSettings,
} from "@/lib/externalAdapters";
import { qualityBadgeClasses } from "@/lib/sourceQuality";

export interface ByosTheaterModalProps {
  open: boolean;
  onClose: () => void;
  onLaunch: (video: ByosVideoSelection, subtitle: ByosSubtitleSelection | null) => void;
}

type ModalTab = "local" | "url" | "adapters";

const ByosTheaterModal = memo(function ByosTheaterModal({
  open,
  onClose,
  onLaunch,
}: ByosTheaterModalProps) {
  const dialogPanelRef = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<ModalTab>("local");
  const [selectedVideo, setSelectedVideo] = useState<ByosVideoSelection | null>(null);
  const [selectedSubtitle, setSelectedSubtitle] = useState<ByosSubtitleSelection | null>(null);
  const [streamUrl, setStreamUrl] = useState("");
  const [refererUrl, setRefererUrl] = useState("");
  const [useRelay, setUseRelay] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [adapters, setAdapters] = useState<ExternalAdapterSettings>(() =>
    loadExternalAdaptersConfig()
  );
  const [adapterSavedMsg, setAdapterSavedMsg] = useState<string | null>(null);

  useOverlayFocusTrap({ open, containerRef: dialogPanelRef });

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const handleVideoFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    setError(null);
    const file = event.target.files?.[0];
    if (!file) return;
    if (selectedVideo?.isObjectUrl) {
      try {
        URL.revokeObjectURL(selectedVideo.url);
      } catch {
        /* ignore */
      }
    }
    const res = createByosLocalVideoSelection(file);
    if (!res.ok || !res.value) {
      setError(res.error || "Unsupported video file.");
      return;
    }
    setSelectedVideo(res.value);
  };

  const handleSubtitleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    setError(null);
    const file = event.target.files?.[0];
    if (!file) return;
    if (selectedSubtitle?.isObjectUrl) {
      try {
        URL.revokeObjectURL(selectedSubtitle.url);
      } catch {
        /* ignore */
      }
    }
    const res = createByosLocalSubtitleSelection(file);
    if (!res.ok || !res.value) {
      setError(res.error || "Unsupported subtitle file.");
      return;
    }
    setSelectedSubtitle(res.value);
  };

  const handleLaunchLocal = () => {
    if (!selectedVideo) {
      setError("Choose a local .mp4, .mkv, or .webm file first.");
      return;
    }
    onLaunch(selectedVideo, selectedSubtitle);
    onClose();
  };

  const handleLaunchUrl = () => {
    setError(null);
    const res = validateByosStreamUrl(streamUrl, {
      referer: refererUrl,
      useRelay,
    });
    if (!res.ok || !res.value) {
      setError(res.error || "Invalid stream URL.");
      return;
    }
    onLaunch(res.value, selectedSubtitle);
    onClose();
  };

  const handleSaveAdapters = () => {
    setError(null);
    setAdapterSavedMsg(null);
    if (adapters.consumetEnabled && adapters.consumetBaseUrl) {
      const check = validateExternalAdapterUrl(adapters.consumetBaseUrl);
      if (!check.ok) {
        setError(`Consumet URL blocked: ${check.reason}`);
        return;
      }
    }
    if (adapters.tmdbEnabled && adapters.tmdbBridgeUrl) {
      const check = validateExternalAdapterUrl(adapters.tmdbBridgeUrl);
      if (!check.ok) {
        setError(`TMDB Bridge URL blocked: ${check.reason}`);
        return;
      }
    }
    if (adapters.userResolverEnabled && adapters.userResolverUrlTemplate) {
      const sample = adapters.userResolverUrlTemplate.replace(/\{[a-zA-Z0-9_]+\}/g, "1");
      const check = validateExternalAdapterUrl(sample);
      if (!check.ok) {
        setError(`User Resolver URL blocked: ${check.reason}`);
        return;
      }
    }
    saveExternalAdaptersConfig(adapters);
    setAdapterSavedMsg("Wave 3 external adapters saved (SSRF-validated).");
  };

  return (
    <div
      data-player-overlay="true"
      data-testid="byos-theater-modal"
      role="dialog"
      aria-modal="true"
      aria-label="BYOS Theater & External Adapters"
      onClick={onClose}
      className="liquid-dialog-backdrop fixed top-0 right-0 bottom-0 left-0 z-[95] flex items-center justify-center p-4"
    >
      <div
        ref={dialogPanelRef}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="glass-strong liquid-popover w-full max-w-[540px] rounded-[24px] p-4 shadow-2xl outline-none"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BsFilm size={15} className="text-[var(--accent)]" />
            <h3 className="text-[14px] font-bold text-white">BYOS Theater &amp; Wave 3 Adapters</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close BYOS Theater"
            className="flex h-9 w-9 items-center justify-center rounded-full text-white/65 hover:bg-white/12 hover:text-white"
          >
            <BsX size={20} />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="mb-3 flex gap-1.5 rounded-2xl bg-white/8 p-1">
          {(
            [
              { id: "local", label: "Local File", icon: BsCloudUpload },
              { id: "url", label: "External URL", icon: BsGlobe2 },
              { id: "adapters", label: "Wave 3 Adapters", icon: BsPlug },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setTab(id);
                setError(null);
              }}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl px-2.5 py-2 text-[12px] font-semibold transition ${
                tab === id
                  ? "bg-white/18 text-white shadow-sm"
                  : "text-white/65 hover:bg-white/10 hover:text-white"
              }`}
            >
              <Icon size={13} />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {tab === "local" && (
          <div className="space-y-3">
            <label className="flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-white/25 bg-white/6 px-4 py-5 text-center transition hover:bg-white/10">
              <BsCloudUpload size={22} className="text-[var(--accent)]" />
              <span className="text-[13px] font-semibold text-white">
                {selectedVideo ? selectedVideo.filename : "Select local video (.mp4, .mkv, .webm)"}
              </span>
              <span className="text-[11px] text-white/60">
                Played locally in-browser with full Anime4K, ASS &amp; Mastering DSP
              </span>
              <input
                type="file"
                accept=".mp4,.mkv,.webm,.m4v,.mov,video/*"
                onChange={handleVideoFileChange}
                className="sr-only"
              />
            </label>

            {selectedVideo && selectedVideo.quality.shortLabel && (
              <div className="flex items-center justify-between rounded-xl border border-white/12 bg-white/6 px-3 py-2 text-[12px]">
                <span className="text-white/75">Detected Quality</span>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[11px] font-bold ${qualityBadgeClasses(selectedVideo.quality.badgeTone)}`}
                >
                  {selectedVideo.quality.shortLabel}
                </span>
              </div>
            )}
          </div>
        )}

        {tab === "url" && (
          <div className="space-y-2.5">
            <div>
              <label className="mb-1 block text-[11px] font-semibold text-white/75">
                Direct Video or HLS (.m3u8) URL (HTTPS only)
              </label>
              <input
                type="url"
                value={streamUrl}
                onChange={(e) => setStreamUrl(e.target.value)}
                placeholder="https://cdn.example.com/episode-1080p.m3u8"
                className="w-full rounded-xl border border-white/18 bg-black/40 px-3 py-2 text-[12.5px] text-white placeholder:text-white/35 focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-semibold text-white/75">
                Optional Referer (SSRF-validated)
              </label>
              <input
                type="url"
                value={refererUrl}
                onChange={(e) => setRefererUrl(e.target.value)}
                placeholder="https://origin.example.com/"
                className="w-full rounded-xl border border-white/18 bg-black/40 px-3 py-2 text-[12.5px] text-white placeholder:text-white/35 focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            <label className="flex items-center gap-2 text-[12px] text-white/80">
              <input
                type="checkbox"
                checked={useRelay}
                onChange={(e) => setUseRelay(e.target.checked)}
                className="h-4 w-4 rounded accent-[var(--accent)]"
              />
              <span>Route through SSRF-validated /api/media relay (fixes CORS &amp; Referer)</span>
            </label>
          </div>
        )}

        {(tab === "local" || tab === "url") && (
          <div className="mt-3 space-y-3">
            <label className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-white/15 bg-white/6 px-3 py-2.5 text-[12px] text-white/85 hover:bg-white/10">
              <span className="flex items-center gap-2 truncate">
                <BsChatSquareText size={15} className="shrink-0 text-[var(--accent)]" />
                <span className="truncate">
                  {selectedSubtitle
                    ? `${selectedSubtitle.filename} (${selectedSubtitle.format.toUpperCase()})`
                    : "Attach external subtitle (.ass, .srt, .vtt · max 12 MB)"}
                </span>
              </span>
              <span className="shrink-0 rounded-lg bg-white/12 px-2 py-0.5 text-[11px] font-semibold">
                Browse
              </span>
              <input
                type="file"
                accept=".ass,.ssa,.srt,.vtt"
                onChange={handleSubtitleFileChange}
                className="sr-only"
              />
            </label>

            <button
              type="button"
              onClick={tab === "local" ? handleLaunchLocal : handleLaunchUrl}
              className="press w-full rounded-xl bg-[var(--accent)] px-4 py-2.5 text-[13px] font-bold text-black transition hover:brightness-110"
            >
              Launch in BYOS Theater
            </button>
          </div>
        )}

        {tab === "adapters" && (
          <div className="space-y-3 text-[12px]">
            <p className="text-[11.5px] text-white/65">
              Opt-in Wave 3 adapters run only when enabled and enforce strict 128-bit IPv6 + IPv4/CGNAT SSRF sandboxing.
            </p>
            <div className="space-y-2 rounded-xl border border-white/12 bg-white/5 p-2.5">
              <label className="flex items-center gap-2 font-semibold text-white">
                <input
                  type="checkbox"
                  checked={adapters.consumetEnabled}
                  onChange={(e) => setAdapters((a) => ({ ...a, consumetEnabled: e.target.checked }))}
                />
                <span>Consumet Bridge</span>
              </label>
              <input
                type="url"
                value={adapters.consumetBaseUrl}
                onChange={(e) => setAdapters((a) => ({ ...a, consumetBaseUrl: e.target.value }))}
                placeholder="https://your-consumet-instance.example.com"
                className="w-full rounded-lg border border-white/15 bg-black/40 px-2.5 py-1.5 text-[12px] text-white placeholder:text-white/35"
              />
            </div>

            <div className="space-y-2 rounded-xl border border-white/12 bg-white/5 p-2.5">
              <label className="flex items-center gap-2 font-semibold text-white">
                <input
                  type="checkbox"
                  checked={adapters.tmdbEnabled}
                  onChange={(e) => setAdapters((a) => ({ ...a, tmdbEnabled: e.target.checked }))}
                />
                <span>TMDB Movie Bridge</span>
              </label>
              <input
                type="url"
                value={adapters.tmdbBridgeUrl}
                onChange={(e) => setAdapters((a) => ({ ...a, tmdbBridgeUrl: e.target.value }))}
                placeholder="https://your-tmdb-bridge.example.com"
                className="w-full rounded-lg border border-white/15 bg-black/40 px-2.5 py-1.5 text-[12px] text-white placeholder:text-white/35"
              />
            </div>

            <div className="space-y-2 rounded-xl border border-white/12 bg-white/5 p-2.5">
              <label className="flex items-center gap-2 font-semibold text-white">
                <input
                  type="checkbox"
                  checked={adapters.userResolverEnabled}
                  onChange={(e) =>
                    setAdapters((a) => ({ ...a, userResolverEnabled: e.target.checked }))
                  }
                />
                <span>Browser-Direct User Resolver</span>
              </label>
              <input
                type="url"
                value={adapters.userResolverUrlTemplate}
                onChange={(e) =>
                  setAdapters((a) => ({ ...a, userResolverUrlTemplate: e.target.value }))
                }
                placeholder="https://resolver.example.com/watch?malId={malId}&ep={ep}&lang={lang}"
                className="w-full rounded-lg border border-white/15 bg-black/40 px-2.5 py-1.5 text-[12px] text-white placeholder:text-white/35"
              />
            </div>

            <button
              type="button"
              onClick={handleSaveAdapters}
              className="press w-full rounded-xl bg-white/18 px-4 py-2 text-[12.5px] font-bold text-white hover:bg-white/25"
            >
              Save Wave 3 Adapter Settings
            </button>
            {adapterSavedMsg && <p className="text-[11.5px] text-emerald-300">{adapterSavedMsg}</p>}
          </div>
        )}

        {error && (
          <p role="alert" className="mt-2.5 rounded-xl border border-rose-400/35 bg-rose-500/15 px-3 py-2 text-[12px] text-rose-200">
            {error}
          </p>
        )}
      </div>
    </div>
  );
});

export default ByosTheaterModal;
