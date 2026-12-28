import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  BsArrowsFullscreen,
  BsBoxArrowUpRight,
  BsFillPlayFill,
  BsXLg,
} from "react-icons/bs";
import { isValidYoutubeId } from "@/lib/themeSongs";

interface TrailerSectionProps {
  trailerId: string;
  title: string;
  banner?: string | null;
  poster?: string | null;
}

/**
 * Cinematic 16:9 HD Trailer Preview & Theater Lightbox.
 * Automatically avoids YouTube's 4:3 letterboxed thumbnails and 120×90 grey placeholders.
 */
const TrailerSection: React.FC<TrailerSectionProps> = ({
  trailerId,
  title,
  banner,
  poster,
}) => {
  const trimmedId = typeof trailerId === "string" ? trailerId.trim() : "";
  const validId = isValidYoutubeId(trimmedId) ? trimmedId : null;
  const [playing, setPlaying] = useState(false);
  const [theater, setTheater] = useState(false);
  const [thumbIdx, setThumbIdx] = useState(0);

  const candidates = useMemo(() => {
    if (!validId) return [];
    const encoded = encodeURIComponent(validId);
    const list: Array<{ url: string; crop43?: boolean }> = [
      { url: `https://i.ytimg.com/vi/${encoded}/maxresdefault.jpg` },
      { url: `https://i.ytimg.com/vi/${encoded}/sddefault.jpg`, crop43: true },
    ];
    if (banner) list.push({ url: banner });
    list.push({ url: `https://i.ytimg.com/vi/${encoded}/hqdefault.jpg`, crop43: true });
    if (poster) list.push({ url: poster });
    return list;
  }, [validId, banner, poster]);

  useEffect(() => {
    setPlaying(false);
    setTheater(false);
    setThumbIdx(0);
  }, [validId]);

  useEffect(() => {
    if (!theater) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTheater(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [theater]);

  if (!validId) return null;

  const activeThumb = candidates[Math.min(thumbIdx, Math.max(0, candidates.length - 1))];
  const encodedId = encodeURIComponent(validId);
  const embedSrc = `https://www.youtube.com/embed/${encodedId}?autoplay=1&rel=0&modestbranding=1&playsinline=1`;
  const watchHref = `https://www.youtube.com/watch?v=${encodedId}`;

  const stepThumbnail = () => {
    setThumbIdx((idx) => (idx + 1 < candidates.length ? idx + 1 : idx));
  };

  return (
    <>
      <section
        id="trailer"
        data-testid="trailer-section"
        className="relative scroll-mt-24 overflow-hidden rounded-[24px] border border-white/12 bg-[#0c1122]/90 shadow-[0_24px_60px_-28px_rgba(0,0,0,0.85)]"
      >
        {/* Subtle ambient backdrop glow sampled from trailer art */}
        {activeThumb && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -inset-8 opacity-25 blur-3xl saturate-150"
            style={{
              backgroundImage: `url(${activeThumb.url})`,
              backgroundSize: "cover",
              backgroundPosition: "center",
            }}
          />
        )}

        <div className="relative z-10 p-4 sm:p-5">
          <header className="mb-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-[10.5px] font-bold uppercase tracking-[0.16em] text-[var(--accent)]">
                Official Trailer · HD · YouTube
              </p>
              <h3 className="mt-0.5 truncate text-[16px] font-semibold tracking-[-0.02em] text-white">
                {title}
              </h3>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setPlaying(false);
                  setTheater(true);
                }}
                data-testid="trailer-theater-btn"
                className="press inline-flex h-10 items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.08] px-3.5 text-[12px] font-semibold text-white/90 transition hover:bg-white/[0.16] hover:text-white"
              >
                <BsArrowsFullscreen size={11} />
                <span>Theater</span>
              </button>
              <a
                href={watchHref}
                target="_blank"
                rel="noopener noreferrer"
                className="press inline-flex h-10 items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.08] px-3.5 text-[12px] font-semibold text-white/80 transition hover:bg-white/[0.16] hover:text-white"
              >
                <span>YouTube</span>
                <BsBoxArrowUpRight size={11} />
              </a>
            </div>
          </header>

          <div className="relative aspect-video w-full overflow-hidden rounded-[18px] bg-black ring-1 ring-white/15 shadow-[0_18px_40px_-18px_rgba(0,0,0,0.85)]">
            {playing && !theater ? (
              <iframe
                src={embedSrc}
                title={`${title} official trailer`}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                referrerPolicy="strict-origin-when-cross-origin"
                allowFullScreen
                className="h-full w-full border-0"
              />
            ) : (
              <button
                type="button"
                onClick={() => setPlaying(true)}
                className="group relative block h-full w-full overflow-hidden text-left"
                aria-label={`Play ${title} official trailer`}
              >
                {activeThumb && (
                  <img
                    src={activeThumb.url}
                    alt={`${title} trailer preview`}
                    referrerPolicy="no-referrer"
                    decoding="async"
                    onError={stepThumbnail}
                    onLoad={(e) => {
                      // YouTube serves a 120×90 grey placeholder when maxresdefault.jpg is missing
                      if (e.currentTarget.naturalWidth <= 120) {
                        stepThumbnail();
                      }
                    }}
                    className={`h-full w-full object-cover transition duration-700 ease-out ${
                      activeThumb.crop43
                        ? "scale-[1.15] group-hover:scale-[1.2]"
                        : "group-hover:scale-[1.04]"
                    }`}
                  />
                )}

                {/* Cinematic vignette & bottom fade */}
                <span className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(0,0,0,0.12)_0%,rgba(6,8,18,0.68)_100%)] transition duration-300 group-hover:bg-[radial-gradient(circle_at_center,rgba(0,0,0,0.05)_0%,rgba(6,8,18,0.52)_100%)]" />
                <span className="pointer-events-none absolute inset-x-0 bottom-0 h-28 bg-gradient-to-t from-[#060914]/90 via-[#060914]/45 to-transparent" />

                {/* Center luminous play disc */}
                <span className="absolute inset-0 m-auto flex h-16 w-16 items-center justify-center rounded-full bg-white text-[#101526] shadow-[0_14px_40px_-6px_rgba(0,0,0,0.85),0_0_0_8px_rgba(255,255,255,0.16)] transition duration-300 group-hover:scale-110 group-hover:shadow-[0_16px_46px_-6px_rgba(0,0,0,0.9),0_0_0_12px_rgba(255,255,255,0.22)]">
                  <BsFillPlayFill size={28} className="ml-1" />
                </span>

                {/* Bottom preview caption */}
                <span className="pointer-events-none absolute inset-x-4 bottom-3.5 flex items-end justify-between gap-3">
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-semibold text-white drop-shadow">
                      Watch Official Preview
                    </span>
                    <span className="block truncate text-[11.5px] text-white/70">
                      16:9 HD · Tap to play inline or open Theater
                    </span>
                  </span>
                </span>
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Cinema Theater Lightbox Modal (portaled to body so parent transforms never clip it) */}
      {theater &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`${title} trailer theater`}
            data-testid="trailer-theater-modal"
            className="liquid-dialog-backdrop fixed inset-0 z-[200] flex items-center justify-center bg-black/80 p-4 sm:p-6"
            onClick={() => setTheater(false)}
          >
            <div
              className="glass-strong liquid-light w-full max-w-5xl overflow-hidden rounded-[24px] shadow-[0_32px_96px_-16px_rgba(0,0,0,0.85)]"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3 sm:px-5">
                <div className="min-w-0">
                  <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-[var(--accent)]">
                    Cinema Theater · Official Trailer
                  </p>
                  <p className="truncate text-[14px] font-semibold text-white">{title}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <a
                    href={watchHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="press inline-flex h-10 items-center gap-1.5 rounded-full bg-white/10 px-3.5 text-[12px] font-semibold text-white/85 hover:bg-white/20 hover:text-white"
                  >
                    <span>YouTube</span>
                    <BsBoxArrowUpRight size={11} />
                  </a>
                  <button
                    type="button"
                    onClick={() => setTheater(false)}
                    aria-label="Close trailer theater"
                    data-testid="trailer-theater-close"
                    className="press flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                  >
                    <BsXLg size={14} />
                  </button>
                </div>
              </div>

              <div className="aspect-video w-full bg-black">
                <iframe
                  src={embedSrc}
                  title={`${title} official trailer theater`}
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  referrerPolicy="strict-origin-when-cross-origin"
                  allowFullScreen
                  className="h-full w-full border-0"
                />
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};

export default TrailerSection;
