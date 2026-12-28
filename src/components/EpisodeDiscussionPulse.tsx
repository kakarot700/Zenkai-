// ─────────────────────────────────────────────────────────────
//  Spoiler-Gated Episode Discussion Pulse + Personal Bookmarks
//
//  Strictly lazy-loaded below the player in WatchAnime.
//  - Discussion Pulse stays locked behind an 80% watch-progress
//    gate OR an explicit "Reveal Discussion" tap so viewers are
//    never spoiled mid-episode.
//  - Personal Timestamped Bookmarks sit alongside so viewers can
//    save moments and jump straight back to any timestamp.
// ─────────────────────────────────────────────────────────────

import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  BsBookmarkFill,
  BsBookmarkPlus,
  BsBoxArrowUpRight,
  BsChatSquareText,
  BsEyeFill,
  BsLockFill,
  BsPlayFill,
  BsTrash,
} from "react-icons/bs";
import useBookmarks, {
  formatBookmarkTimestamp,
  requestPlayerSeek,
} from "@/lib/bookmarks";
import { apiUrl } from "@/lib/apiOrigin";
import { createAbortController } from "@/lib/browserCompat";
import {
  isAniListActivitySpoilerSafe,
  mentionsFutureEpisodeInText,
  type EpisodeDiscussionPulsePayload,
} from "@/server/discussion";

export const SPOILER_UNLOCK_THRESHOLD = 0.8;

export interface EpisodeDiscussionPulseProps {
  animeId: string;
  animeTitle: string;
  episodeNumber: number;
  malId?: number | null;
  watchProgressRatio: number;
  getCurrentTimeSec: () => number;
}

const EpisodeDiscussionPulse = memo(function EpisodeDiscussionPulse({
  animeId,
  animeTitle,
  episodeNumber,
  malId,
  watchProgressRatio,
  getCurrentTimeSec,
}: EpisodeDiscussionPulseProps) {
  const [manualReveal, setManualReveal] = useState(false);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<EpisodeDiscussionPulsePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noteInput, setNoteInput] = useState("");

  const allBookmarks = useBookmarks((s) => s.items);
  const addBookmark = useBookmarks((s) => s.addBookmark);
  const removeBookmark = useBookmarks((s) => s.removeBookmark);

  // Reset manual reveal & fetched discussion whenever episode changes
  useEffect(() => {
    setManualReveal(false);
    setData(null);
    setError(null);
  }, [animeId, episodeNumber]);

  const unlocked = manualReveal || watchProgressRatio >= SPOILER_UNLOCK_THRESHOLD;

  const episodeBookmarks = useMemo(
    () =>
      allBookmarks
        .filter((item) => item.animeId === animeId && item.episodeNumber === episodeNumber)
        .sort((a, b) => a.timestampSec - b.timestampSec),
    [allBookmarks, animeId, episodeNumber]
  );

  const loadDiscussion = useCallback(
    (signal?: AbortSignal) => {
      if (!animeTitle) return;
      setLoading(true);
      setError(null);
      const params = new URLSearchParams({
        title: animeTitle,
        ep: String(episodeNumber),
      });
      if (malId && malId > 0) params.set("malId", String(malId));
      const endpoint = apiUrl(`/api/discussion?${params.toString()}`);

      void fetch(endpoint, { signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return (await res.json()) as EpisodeDiscussionPulsePayload;
        })
        .then((payload) => {
          // Defensive client-side zero-leak filter so cached/mocked responses
          // can never surface future-episode threads or AniList progress.
          const safePayload: EpisodeDiscussionPulsePayload = {
            ...payload,
            redditThreads: Array.isArray(payload.redditThreads)
              ? payload.redditThreads.filter(
                  (t) => !mentionsFutureEpisodeInText(t.title, episodeNumber)
                )
              : [],
            anilistActivity: Array.isArray(payload.anilistActivity)
              ? payload.anilistActivity.filter((act) =>
                  isAniListActivitySpoilerSafe(act, episodeNumber)
                )
              : [],
          };
          setData(safePayload);
          setLoading(false);
        })
        .catch((err) => {
          if (signal?.aborted) return;
          setError(err instanceof Error ? err.message : "Unable to load episode discussion.");
          setLoading(false);
        });
    },
    [animeTitle, episodeNumber, malId]
  );

  useEffect(() => {
    if (!unlocked || data || !animeTitle) return;
    const ctrl = createAbortController();
    loadDiscussion(ctrl.signal);
    return () => ctrl.abort();
  }, [unlocked, data, animeTitle, loadDiscussion]);

  const handleSaveBookmark = (e: React.FormEvent) => {
    e.preventDefault();
    const sec = Math.max(0, Math.floor(getCurrentTimeSec()));
    addBookmark({
      animeId,
      episodeNumber,
      timestampSec: sec,
      note: noteInput.trim() || `Moment at ${formatBookmarkTimestamp(sec)}`,
    });
    setNoteInput("");
  };

  const progressPct = Math.min(100, Math.max(0, Math.round(watchProgressRatio * 100)));

  return (
    <section
      data-testid="episode-discussion-pulse"
      aria-label="Episode Discussion Pulse and Personal Bookmarks"
      className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-12"
    >
      {/* Spoiler-Gated Discussion Pulse */}
      <div className="wave-c-panel p-4 xl:col-span-7">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent)]/18 text-[var(--accent)]">
              <BsChatSquareText size={14} />
            </span>
            <div>
              <h3 className="text-[14px] font-bold text-white">Episode {episodeNumber} Discussion Pulse</h3>
              <p className="text-[11px] text-white/60">
                r/anime threads &amp; AniList episode reactions
              </p>
            </div>
          </div>
          <span
            data-testid="discussion-gate-badge"
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10.5px] font-semibold ${
              unlocked
                ? "bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-400/35"
                : "bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/35"
            }`}
          >
            {unlocked ? <BsEyeFill size={10} /> : <BsLockFill size={10} />}
            {unlocked ? "Unlocked" : `Spoiler Gate · ${progressPct}% / 80%`}
          </span>
        </div>

        {!unlocked ? (
          <div
            data-testid="discussion-spoiler-gate"
            data-spoiler-locked="true"
            className="rounded-2xl border border-white/12 bg-black/30 p-4 text-center"
          >
            <p className="text-[13px] font-semibold text-white">
              Spoilers locked until 80% episode progress
            </p>
            <p className="mt-1 text-[11.5px] text-white/65">
              Keep watching to auto-unlock community reactions, or reveal manually if you&apos;ve already seen this episode.
            </p>
            <div className="mx-auto mt-3 h-1.5 max-w-[240px] overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-[var(--accent)] transition-all"
                style={{ width: `${Math.min(100, Math.round((progressPct / 80) * 100))}%` }}
              />
            </div>
            <button
              type="button"
              data-testid="reveal-discussion-btn"
              onClick={() => setManualReveal(true)}
              className="press mt-3.5 inline-flex min-h-[38px] items-center gap-1.5 rounded-full bg-white/12 px-4 py-1.5 text-[12px] font-semibold text-white transition hover:bg-white/20"
            >
              <BsEyeFill size={12} />
              Reveal Discussion
            </button>
          </div>
        ) : (
          <div data-testid="discussion-pulse-content" className="space-y-3">
            {loading && (
              <p className="py-4 text-center text-[12px] text-white/60">
                Loading r/anime &amp; AniList discussion pulse…
              </p>
            )}
            {error && (
              <div className="rounded-xl bg-white/[0.06] px-3 py-2.5 text-[12px] text-white/75">
                Could not reach discussion feed ({error}).
              </div>
            )}
            {data?.notice && (
              <p className="rounded-xl bg-amber-500/12 px-3 py-2 text-[11.5px] text-amber-200">
                {data.notice}
              </p>
            )}
            {data && !loading && (
              <>
                <div>
                  <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-white/50">
                    r/anime Threads
                  </p>
                  {data.redditThreads.length === 0 ? (
                    <p className="rounded-xl bg-white/[0.04] px-3 py-2 text-[11.5px] text-white/55">
                      No r/anime discussion thread matched Episode {episodeNumber} yet.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {data.redditThreads.map((thread) => (
                        <a
                          key={thread.id}
                          href={thread.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-start justify-between gap-2 rounded-xl bg-white/[0.06] px-3 py-2 text-[12px] text-white transition hover:bg-white/12"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block font-semibold text-white/95">{thread.title}</span>
                            <span className="mt-0.5 block text-[10.5px] text-white/55">
                              ▲ {thread.score} · {thread.numComments} comments · u/{thread.author}
                            </span>
                          </span>
                          <BsBoxArrowUpRight size={11} className="mt-1 shrink-0 text-white/50" />
                        </a>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-white/50">
                    AniList Activity Pulse
                  </p>
                  {data.anilistActivity.length === 0 ? (
                    <p className="rounded-xl bg-white/[0.04] px-3 py-2 text-[11.5px] text-white/55">
                      No recent AniList episode activity found.
                    </p>
                  ) : (
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {data.anilistActivity.map((act) => (
                        <div
                          key={act.id}
                          className="rounded-xl bg-white/[0.05] px-3 py-2 text-[11.5px] text-white/85"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-semibold text-[var(--accent)]">
                              {act.userName}
                            </span>
                            <span className="shrink-0 text-[10px] text-white/50">
                              ♥ {act.likeCount}
                            </span>
                          </div>
                          <p className="mt-0.5 truncate text-[11px] text-white/70">
                            {act.status} {act.progress ? `ep ${act.progress}` : ""}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Personal Timestamped Bookmarks */}
      <div className="wave-c-panel p-4 xl:col-span-5" data-testid="episode-bookmarks-panel">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent)]/18 text-[var(--accent)]">
              <BsBookmarkFill size={13} />
            </span>
            <div>
              <h3 className="text-[14px] font-bold text-white">Timestamped Bookmarks</h3>
              <p className="text-[11px] text-white/60">
                Save favorite scenes · synced to your account
              </p>
            </div>
          </div>
          <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[11px] font-semibold text-white/75">
            {episodeBookmarks.length}
          </span>
        </div>

        <form onSubmit={handleSaveBookmark} className="mb-3 flex items-center gap-1.5">
          <input
            type="text"
            data-testid="bookmark-note-input"
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
            placeholder="Optional note (e.g. Sakuga fight)"
            maxLength={140}
            aria-label="Bookmark note"
            className="min-h-[38px] min-w-0 flex-1 rounded-xl border border-white/15 bg-black/35 px-3 text-[12px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="submit"
            data-testid="bookmark-save-btn"
            className="press inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)]/25 px-3 text-[12px] font-semibold text-[var(--accent)] ring-1 ring-[var(--accent)]/40 transition hover:bg-[var(--accent)]/35"
          >
            <BsBookmarkPlus size={13} />
            Save
          </button>
        </form>

        {episodeBookmarks.length === 0 ? (
          <p className="rounded-xl bg-white/[0.04] px-3 py-4 text-center text-[11.5px] text-white/55">
            No bookmarks on Episode {episodeNumber} yet. Tap Save to pin the current timestamp.
          </p>
        ) : (
          <div className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
            {episodeBookmarks.map((bm) => (
              <div
                key={bm.id}
                data-testid="bookmark-item"
                className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.06] px-2.5 py-2 transition hover:bg-white/10"
              >
                <button
                  type="button"
                  onClick={() => requestPlayerSeek(bm.timestampSec)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)]/20 px-2 py-1 font-mono text-[11px] font-bold text-[var(--accent)]">
                    <BsPlayFill size={10} />
                    {formatBookmarkTimestamp(bm.timestampSec)}
                  </span>
                  <span className="truncate text-[12px] text-white/90">{bm.note}</span>
                </button>
                <button
                  type="button"
                  onClick={() => removeBookmark(bm.id)}
                  aria-label={`Delete bookmark at ${formatBookmarkTimestamp(bm.timestampSec)}`}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-white/50 hover:bg-white/12 hover:text-red-300"
                >
                  <BsTrash size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
});

export default EpisodeDiscussionPulse;
