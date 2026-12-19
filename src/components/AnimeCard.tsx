import React, { useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { BsFillPlayFill, BsStarFill } from "react-icons/bs";
import Img from "./Img";
import { cn } from "@/utils/cn";
import { getShow } from "@/server/allanime";
import { prefetchDirectStream } from "@/lib/directStream";
import { preloadHlsEngine } from "./NativePlayer";
import usePlayerSettings from "@/lib/playerSettings";

interface AnimeCardProps {
  show: {
    _id: string;
    name: string;
    thumbnail: string | null;
    malId?: number | null;
    aniListId?: number | null;
    type?: string | null;
    episodeCount?: number | null;
    score?: number | null;
  };
  className?: string;
  /** small label rendered as a pill above the title (e.g. "Episode 12") */
  tag?: string;
  /** clamp of the title, 1 or 2 lines */
  lines?: 1 | 2;
}

/**
 * Content-first poster tile with hover stream pre-warming and 1-click instant
 * play so clicking an anime starts playing as fast as possible.
 */
const AnimeCard: React.FC<AnimeCardProps> = ({ show, className, tag, lines = 2 }) => {
  const navigate = useNavigate();
  const defaultLang = usePlayerSettings((s) => s.playback.defaultLang);
  const eps = show.episodeCount ? `${show.episodeCount} eps` : "";
  const timerRef = useRef<number | null>(null);

  const warmShow = () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      void getShow(show._id)
        .then((detail) => {
          if (detail.malId || detail.aniListId) {
            prefetchDirectStream({ malId: detail.malId, aniListId: detail.aniListId }, 1, defaultLang);
          }
        })
        .catch(() => undefined);
      if (show.malId || show.aniListId) {
        void preloadHlsEngine();
        prefetchDirectStream(
          { malId: show.malId ?? null, aniListId: show.aniListId ?? null },
          1,
          defaultLang
        );
      }
    }, 120);
  };

  const cancelWarm = () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const handleQuickPlay = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void preloadHlsEngine();
    if (show.malId || show.aniListId) {
      prefetchDirectStream(
        { malId: show.malId ?? null, aniListId: show.aniListId ?? null },
        1,
        defaultLang
      );
    }
    navigate(`/watch/${show._id}/1?lang=${defaultLang}`);
  };

  return (
    <Link
      to={`/anime/${show._id}`}
      onPointerEnter={warmShow}
      onPointerLeave={cancelWarm}
      onFocus={warmShow}
      onBlur={cancelWarm}
      className={cn(
        "group lift relative block aspect-[2/3] w-full overflow-hidden rounded-[22px]",
        "bg-white/10 ring-1 ring-white/12",
        className
      )}
    >
      <Img
        src={show.thumbnail}
        alt={show.name}
        className="absolute! inset-0 h-full w-full"
        imgClassName="transition duration-[600ms] ease-out group-hover:scale-[1.07]"
      />

      {/* hover veil + 1-click instant play */}
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/30 opacity-0 transition duration-300 group-hover:opacity-100 group-focus-within:opacity-100">
        <button
          type="button"
          onClick={handleQuickPlay}
          aria-label={`Play ${show.name} Episode 1 now`}
          title="Play Episode 1 immediately"
          className="press flex h-12 w-12 scale-90 items-center justify-center rounded-full glass liquid-primary text-[var(--ink)] shadow-[0_8px_24px_-8px_rgba(0,0,0,0.6)] transition duration-300 group-hover:pointer-events-auto group-hover:scale-100 focus-visible:pointer-events-auto focus-visible:scale-100"
        >
          <BsFillPlayFill size={20} className="ml-0.5" />
        </button>
      </div>

      {/* top row */}
      <div className="absolute inset-x-2 top-2 flex items-start justify-between gap-1.5">
        {tag ? (
          <span className="chip media-badge">{tag}</span>
        ) : (
          <span />
        )}
        {typeof show.score === "number" && show.score > 0 && (
          <span className="chip media-badge">
            <BsStarFill size={8} />
            {show.score.toFixed(1)}
          </span>
        )}
      </div>

      {/* title plate */}
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/50 to-transparent p-3 pt-12">
        <p
          className={cn(
            "text-[12.5px] font-semibold leading-snug tracking-[-0.005em] text-white",
            lines === 1 ? "truncate" : "line-clamp-2"
          )}
        >
          {show.name}
        </p>
        {(show.type || eps) && (
          <p className="mt-0.5 truncate text-[11px] text-white/55">
            {[show.type, eps].filter(Boolean).join(" · ")}
          </p>
        )}
      </div>
    </Link>
  );
};

export default AnimeCard;
