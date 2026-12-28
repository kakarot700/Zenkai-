// ─────────────────────────────────────────────────────────────
//  Dedicated Offline Vault (/downloads)
//
//  Groups downloaded episodes by series with total storage used,
//  offline status badge, per-episode progress, cached .vtt &
//  AniSkip badges, "Auto-Delete After Watching" toggle, active
//  batch queue monitor, and 1-tap in-app offline playback via
//  NativePlayer.
// ─────────────────────────────────────────────────────────────

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  BsBadgeCcFill,
  BsCheckCircleFill,
  BsCloudArrowDown,
  BsCollectionPlay,
  BsFastForwardFill,
  BsHddStack,
  BsPlayFill,
  BsTrash,
  BsWifi,
  BsWifiOff,
  BsX,
} from "react-icons/bs";
import PageShell from "@/components/PageShell";
import { BlackPill, Card, EmptyState, GhostPill, IconBadge, Panel } from "@/components/ui";
import { useBatchDownloadQueue } from "@/lib/batchDownloadQueue";
import { useDownloadStore } from "@/lib/downloadStore";
import {
  deleteOfflineEpisode,
  deleteOfflineSeries,
  groupOfflineBySeries,
  handleEpisodeWatchedForAutoDelete,
  loadOfflineEpisodePlayback,
  totalOfflineBytes,
  useOfflineVaultStore,
  type OfflineEpisodeRecord,
  type OfflinePlaybackSource,
} from "@/lib/offlineVault";
import { formatBytes, progressText } from "@/lib/progress";
import useToasts from "@/lib/toast";
import useUserList from "@/lib/userlist";

const NativePlayer = lazy(() => import("@/components/NativePlayer"));

export default function DownloadsPage() {
  const push = useToasts((s) => s.push);
  const entries = useOfflineVaultStore((s) => s.entries);
  const autoDeleteAfterWatching = useOfflineVaultStore((s) => s.autoDeleteAfterWatching);
  const setAutoDeleteAfterWatching = useOfflineVaultStore((s) => s.setAutoDeleteAfterWatching);
  const updateWatchProgress = useOfflineVaultStore((s) => s.updateWatchProgress);

  const activeDownload = useDownloadStore((s) => s.active);
  const cancelDownload = useDownloadStore((s) => s.cancelJob);
  const batchItems = useBatchDownloadQueue((s) => s.items);
  const clearBatchQueue = useBatchDownloadQueue((s) => s.clearAll);
  const markWatched = useUserList((s) => s.markWatched);

  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? navigator.onLine !== false : true
  );
  const [playingEpisode, setPlayingEpisode] = useState<{
    record: OfflineEpisodeRecord;
    source: OfflinePlaybackSource;
  } | null>(null);
  const [loadingEpisodeId, setLoadingEpisodeId] = useState<string | null>(null);
  const playbackCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const closeOfflinePlayer = useCallback(() => {
    if (playbackCleanupRef.current) {
      playbackCleanupRef.current();
      playbackCleanupRef.current = null;
    }
    setPlayingEpisode(null);
  }, []);

  useEffect(() => {
    return () => {
      if (playbackCleanupRef.current) {
        playbackCleanupRef.current();
        playbackCleanupRef.current = null;
      }
    };
  }, []);

  const seriesGroups = useMemo(() => groupOfflineBySeries(entries), [entries]);
  const totalBytes = useMemo(() => totalOfflineBytes(entries), [entries]);
  const totalEpisodes = useMemo(() => Object.keys(entries).length, [entries]);

  const handlePlayOffline = async (record: OfflineEpisodeRecord) => {
    setLoadingEpisodeId(record.id);
    try {
      const source = await loadOfflineEpisodePlayback(record);
      if (!source) {
        push("Offline video file unavailable", "error", {
          detail: "The cached file could not be opened from device storage.",
        });
        return;
      }
      if (playbackCleanupRef.current) {
        playbackCleanupRef.current();
      }
      playbackCleanupRef.current = source.cleanup;
      setPlayingEpisode({ record, source });
    } catch (err) {
      push("Could not start offline playback", "error", {
        detail: err instanceof Error ? err.message : "Try re-downloading this episode.",
      });
    } finally {
      setLoadingEpisodeId(null);
    }
  };

  const handleDeleteEpisode = async (record: OfflineEpisodeRecord) => {
    if (playingEpisode?.record.id === record.id) {
      closeOfflinePlayer();
    }
    const res = await deleteOfflineEpisode(record.id);
    if (res.deleted) {
      push(`Removed Episode ${record.ep}`, "info", {
        detail: `${record.title} · Freed ${formatBytes(res.freedBytes)}`,
      });
    }
  };

  const handleDeleteSeries = async (showId: string, title: string) => {
    if (playingEpisode?.record.showId === showId) {
      closeOfflinePlayer();
    }
    const res = await deleteOfflineSeries(showId);
    if (res.count > 0) {
      push(`Cleared ${title}`, "info", {
        detail: `Removed ${res.count} episode${res.count === 1 ? "" : "s"} · Freed ${formatBytes(res.freedBytes)}`,
      });
    }
  };

  const handleOfflineEpisodeEnded = async (record: OfflineEpisodeRecord) => {
    markWatched(record.showId, record.lang, record.ep);
    const result = await handleEpisodeWatchedForAutoDelete({
      showId: record.showId,
      ep: record.ep,
      lang: record.lang,
    });
    if (result.deleted) {
      closeOfflinePlayer();
      push("Auto-deleted watched episode", "info", {
        detail: `${record.title} Ep ${record.ep} · Freed ${formatBytes(result.freedBytes)}`,
      });
    }
  };

  return (
    <PageShell
      eyebrow="Offline vault"
      title="Downloads"
      subtitle="Play downloaded episodes anywhere with full Liquid Glass controls, local subtitles, and cached skip markers."
      width="wide"
      action={
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="vault-network-badge"
            className={`inline-flex h-9 items-center gap-1.5 rounded-full border px-3.5 text-[12px] font-semibold ${
              isOnline
                ? "border-emerald-400/25 bg-emerald-500/12 text-emerald-200"
                : "border-amber-400/30 bg-amber-500/15 text-amber-200"
            }`}
          >
            {isOnline ? <BsWifi size={13} /> : <BsWifiOff size={13} />}
            {isOnline ? "Online · Vault Ready" : "Offline Mode"}
          </span>
          <Link
            to="/mylist"
            className="glass press inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[12px] font-semibold text-white/90 transition hover:bg-white/20"
          >
            My List
          </Link>
        </div>
      }
    >
      {/* Summary Panels */}
      <section data-testid="vault-summary" className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Panel
          icon={<BsCloudArrowDown size={13} />}
          label="Episodes"
          value={totalEpisodes}
          meta="Stored in Offline Vault"
        />
        <Panel
          icon={<BsCollectionPlay size={13} />}
          label="Series"
          value={seriesGroups.length}
          meta="Grouped offline titles"
        />
        <Panel
          icon={<BsHddStack size={13} />}
          label="Storage Used"
          value={formatBytes(totalBytes)}
          meta="OPFS / IndexedDB / Device"
        />
        <Panel
          icon={<BsCheckCircleFill size={13} />}
          label="Auto-Delete"
          value={autoDeleteAfterWatching ? "On" : "Off"}
          meta="After episode finishes"
        />
      </section>

      {/* Auto-Delete After Watching Toggle */}
      <Card
        className="mb-6"
        title="Vault Storage Controls"
        meta="Keep device storage tidy automatically after you finish watching"
        badge={
          <IconBadge tone="ink">
            <BsHddStack size={13} />
          </IconBadge>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px] font-semibold text-white">Auto-Delete After Watching</p>
            <p className="mt-0.5 text-[12px] text-white/60">
              Automatically removes the local offline copy from this device once an episode is
              completed so you never run out of space.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoDeleteAfterWatching}
            data-testid="auto-delete-toggle"
            onClick={() => {
              const next = !autoDeleteAfterWatching;
              setAutoDeleteAfterWatching(next);
              push(
                next ? "Auto-Delete After Watching enabled" : "Auto-Delete After Watching disabled",
                "info"
              );
            }}
            className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition ${
              autoDeleteAfterWatching ? "bg-[var(--accent)]" : "bg-white/15"
            }`}
          >
            <span
              className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                autoDeleteAfterWatching ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>
      </Card>

      {/* Active Download or Batch Queue Progress */}
      {(activeDownload || batchItems.length > 0) && (
        <Card
          className="mb-6"
          title="Active Downloads & Batch Queue"
          meta={
            activeDownload
              ? `${activeDownload.title} · Episode ${activeDownload.ep}`
              : `${batchItems.length} episode${batchItems.length === 1 ? "" : "s"} in queue`
          }
          badge={
            <IconBadge tone="ink">
              <BsCloudArrowDown size={13} />
            </IconBadge>
          }
          action={
            batchItems.length > 0 ? (
              <GhostPill type="button" onClick={clearBatchQueue}>
                Clear Queue
              </GhostPill>
            ) : undefined
          }
        >
          {activeDownload && (
            <div className="mb-3 rounded-2xl border border-white/10 bg-white/[0.04] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-semibold text-white">
                    {activeDownload.title} · Ep {activeDownload.ep} ({activeDownload.lang.toUpperCase()})
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-white/60">
                    {progressText(activeDownload)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={cancelDownload}
                  className="rounded-full bg-white/10 px-3 py-1 text-[11.5px] font-semibold text-white/80 hover:bg-white/20"
                >
                  Cancel
                </button>
              </div>
              <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                <div
                  className="h-full rounded-full bg-[var(--accent)] transition-all duration-200"
                  style={{ width: `${Math.max(4, activeDownload.percent ?? 8)}%` }}
                />
              </div>
            </div>
          )}

          {batchItems.length > 0 && (
            <div className="space-y-1.5">
              {batchItems.slice(0, 10).map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.03] px-3 py-2 text-[12px]"
                >
                  <span className="truncate text-white/85">
                    {item.title} · Ep {item.ep} ({item.lang.toUpperCase()})
                  </span>
                  <span className="shrink-0 rounded-full bg-white/[0.08] px-2 py-0.5 text-[10.5px] font-semibold capitalize text-white/75">
                    {item.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      {/* 1-Tap In-App Offline Player Overlay */}
      {playingEpisode && (
        <div
          data-testid="offline-player-modal"
          role="dialog"
          aria-label={`Playing ${playingEpisode.record.title} Episode ${playingEpisode.record.ep} offline`}
          className="mb-6 overflow-hidden rounded-[28px] border border-white/15 bg-[#050b16] shadow-2xl"
        >
          <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
            <div className="min-w-0">
              <p className="truncate text-[13.5px] font-semibold text-white">
                {playingEpisode.record.title} · Episode {playingEpisode.record.ep}
              </p>
              <p className="text-[11px] text-emerald-300">
                Playing Offline ({playingEpisode.record.storageTier.toUpperCase()}) ·{" "}
                {playingEpisode.source.tracks.length} local sub track
                {playingEpisode.source.tracks.length === 1 ? "" : "s"} ·{" "}
                {playingEpisode.source.skipMarkers.length} cached skip marker
                {playingEpisode.source.skipMarkers.length === 1 ? "" : "s"}
              </p>
            </div>
            <button
              type="button"
              data-testid="close-offline-player-btn"
              onClick={closeOfflinePlayer}
              aria-label="Close offline player"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-white/80 transition hover:bg-white/20 hover:text-white"
            >
              <BsX size={18} />
            </button>
          </div>
          <div className="relative aspect-video w-full bg-black">
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center text-[13px] text-white/60">
                  Loading offline player…
                </div>
              }
            >
              <NativePlayer
                playlist={playingEpisode.source.url}
                tracks={playingEpisode.source.tracks}
                skipMarkers={playingEpisode.source.skipMarkers}
                title={`${playingEpisode.record.title} · Ep ${playingEpisode.record.ep}`}
                subtitleMeta="Offline Vault"
                lang={playingEpisode.record.lang}
                episodeKey={`offline:${playingEpisode.record.id}`}
                sourceId="offline-vault"
                sourceLabel="Offline Vault"
                poster={playingEpisode.record.poster}
                malId={playingEpisode.record.malId}
                episodeNumber={playingEpisode.record.ep}
                onPlayback={() => undefined}
                onProgress={(sec, dur) => {
                  if (dur > 10 && sec > 0) {
                    const pct = Math.round((sec / dur) * 100);
                    updateWatchProgress(playingEpisode.record.id, pct);
                    if (pct >= 80) {
                      void import("@/lib/trackerSync")
                        .then(({ maybeAutoScrobbleEpisode }) =>
                          maybeAutoScrobbleEpisode({
                            animeKey: playingEpisode.record.showId,
                            ep: playingEpisode.record.ep,
                            lang: playingEpisode.record.lang,
                            currentTime: sec,
                            duration: dur,
                            aniListId: playingEpisode.record.aniListId,
                            malId: playingEpisode.record.malId,
                          })
                        )
                        .catch(() => undefined);
                    }
                  }
                }}
                onEnded={() => void handleOfflineEpisodeEnded(playingEpisode.record)}
                onFatal={() => {
                  push("Offline playback error", "error", {
                    detail: "Your browser could not decode this cached file.",
                  });
                }}
              />
            </Suspense>
          </div>
        </div>
      )}

      {/* Series-Grouped Offline Library */}
      {seriesGroups.length === 0 ? (
        <EmptyState
          title="Your Offline Vault is empty"
          description="Download individual episodes from the watch page or queue the next 5 unwatched episodes from any anime detail page."
          action={
            <Link to="/browse">
              <BlackPill className="glass liquid-primary text-[var(--ink)] hover:bg-white/15">
                Browse anime
              </BlackPill>
            </Link>
          }
        />
      ) : (
        <div data-testid="vault-series-list" className="space-y-4">
          {seriesGroups.map((group) => (
            <div key={group.showId} data-testid={`vault-series-${group.showId}`}>
            <Card
              title={group.title}
              meta={`${group.episodeCount} episode${group.episodeCount === 1 ? "" : "s"} · ${formatBytes(group.totalBytes)} · ${group.watchedCount}/${group.episodeCount} watched`}
              badge={
                group.poster ? (
                  <img
                    src={group.poster}
                    alt=""
                    className="h-9 w-7 rounded-lg object-cover ring-1 ring-white/15"
                  />
                ) : (
                  <IconBadge tone="ink">
                    <BsCloudArrowDown size={13} />
                  </IconBadge>
                )
              }
              action={
                <button
                  type="button"
                  data-testid={`delete-series-${group.showId}`}
                  onClick={() => void handleDeleteSeries(group.showId, group.title)}
                  className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.07] px-3 py-1.5 text-[11.5px] font-semibold text-rose-300 transition hover:bg-rose-500/20"
                >
                  <BsTrash size={12} />
                  Delete Series
                </button>
              }
            >
              <div className="space-y-2">
                {group.episodes.map((ep) => {
                  const pct = ep.completed ? 100 : ep.watchedPercent ?? 0;
                  return (
                    <div
                      key={ep.id}
                      data-testid={`vault-episode-${ep.id}`}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-white/[0.035] px-3.5 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="tnum text-[13px] font-semibold text-white">
                            Episode {ep.ep}
                          </span>
                          <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[10px] font-semibold uppercase text-white/80">
                            {ep.lang}
                          </span>
                          {ep.height ? (
                            <span className="tnum rounded-full bg-white/[0.08] px-2 py-0.5 text-[10px] font-semibold text-white/75">
                              {ep.height}p
                            </span>
                          ) : null}
                          <span className="tnum text-[11px] text-white/55">
                            {formatBytes(ep.bytes)}
                          </span>
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                            Offline Ready
                          </span>
                          {ep.subtitles.length > 0 && (
                            <span
                              title="Saved local .vtt subtitle tracks"
                              className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-200"
                            >
                              <BsBadgeCcFill size={10} />
                              {ep.subtitles.length} VTT
                            </span>
                          )}
                          {ep.skipMarkers.length > 0 && (
                            <span
                              title="Cached AniSkip intro/outro timestamps"
                              className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-200"
                            >
                              <BsFastForwardFill size={10} />
                              AniSkip
                            </span>
                          )}
                        </div>
                        {pct > 0 && (
                          <div className="mt-2 flex items-center gap-2">
                            <div className="h-1 w-32 overflow-hidden rounded-full bg-white/10">
                              <div
                                className="h-full rounded-full bg-[var(--accent)]"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="tnum text-[10.5px] text-white/55">
                              {ep.completed ? "Watched" : `${pct}%`}
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={loadingEpisodeId === ep.id}
                          data-testid={`play-offline-${ep.id}`}
                          onClick={() => void handlePlayOffline(ep)}
                          className="glass liquid-primary press inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-semibold text-[var(--ink)] disabled:opacity-60"
                        >
                          <BsPlayFill size={15} />
                          {loadingEpisodeId === ep.id ? "Opening…" : "Play Offline"}
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete Episode ${ep.ep}`}
                          data-testid={`delete-episode-${ep.id}`}
                          onClick={() => void handleDeleteEpisode(ep)}
                          className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-white/[0.06] text-white/65 transition hover:bg-rose-500/20 hover:text-rose-200"
                        >
                          <BsTrash size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>
            </div>
          ))}
        </div>
      )}
    </PageShell>
  );
}
