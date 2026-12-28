import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BsArrowClockwise, BsBoxArrowUpRight, BsCheck2, BsClipboard, BsDownload, BsPauseFill, BsX } from "react-icons/bs";
import Sheet from "./Sheet";
import { createAbortController } from "@/lib/browserCompat";
import useToasts from "@/lib/toast";
import {
  CROSS_ORIGIN_MESSAGE,
  downloadName,
  fileStem,
  hostLabel,
  canSaveDirectly,
  saveBlobAsync,
  saveUrl,
  saveWithGesture,
} from "@/lib/download";
import { isCrossOriginMediaRelay, mediaRelayApiUrl } from "@/lib/apiOrigin";
import {
  downloadUrlNative,
  isNativeDownloaderAvailable,
  isNativeEpisodeEngineAvailable,
} from "@/lib/androidDownloader";
import {
  canSaveEpisode,
  probeMedia,
  type EpisodeStage,
  type QualityOption,
} from "@/lib/episodeDownload";
import {
  hostNeedsRelay,
  raceDirectStreams,
  type DirectStreamResult,
} from "@/lib/directStream";
import {
  getCachedMasterManifest,
  variantsToDownloadQualities,
} from "@/lib/hlsManifestCache";
import { resolveStream } from "@/lib/megaplay";
import usePlayerSettings, { type DownloadSpeedMode } from "@/lib/playerSettings";
import { startEpisodeDownload } from "@/lib/downloadManager";
import { useDownloadStore } from "@/lib/downloadStore";
import {
  promptSaveFileHandle,
  supportsFileSystemAccess,
  type FileSystemFileHandleLike,
} from "@/lib/diskSink";
import { prewarmRemuxWorker } from "@/lib/remux";
import {
  buildCheckpointId,
  countBits,
  loadCheckpoint,
  type DownloadCheckpoint,
} from "@/lib/downloadCheckpoint";
import type { NetworkHint } from "@/lib/network";
import { boundWindow, formatClock } from "@/lib/clip";
import { formatBytes, progressText } from "@/lib/progress";
import { etaFor, hintLabel, hintMbps, readNetworkHint, suggestHeight } from "@/lib/network";
import ClipPicker from "./ClipPicker";

const P2PEpisodeDropPanel = lazy(() => import("./P2PEpisodeDropPanel"));
import { pickSubtitleTrack, type SubtitleTrack } from "@/lib/subtitles";
import { createTransport } from "@/lib/transport";
import { STREAM_SERVERS, type StreamLang } from "@/server/stream";

interface DownloadSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  ids: { malId: number | null; aniListId: number | null };
  ep: number;
  lang: StreamLang;
  /** the server currently inside the player, marked so it is easy to find */
  activeId?: string | null;
  /** already-resolved direct stream from the active player for 0ms instant probe */
  activeStream?: DirectStreamResult | null;
  /** watch route path so the floating mini-bar can reopen this episode's sheet */
  routePath?: string | null;
  /** show poster URL for Offline Vault indexing */
  poster?: string | null;
  /** close the sheet and return the viewer to episode navigation */
  onChangeEpisode?: () => void;
}

interface Row {
  id: string;
  label: string;
  url: string;
  host: string;
  saveable: boolean;
}

const STAGE_LABEL: Record<EpisodeStage, string> = {
  resolving: "Connecting to stream…",
  preparing: "Preparing quality…",
  downloading: "Downloading",
  paused: "Waiting for connection…",
  saving: "Finalizing MP4…",
};

const SPEED_MODE_LABEL: Record<DownloadSpeedMode, string> = {
  turbo: "Turbo · Max parallel + worker",
  balanced: "Balanced · Adaptive parallel",
  saver: "Data Saver · Light parallel",
};

/**
 * Direct episode & clip downloader powered by Otaku's own multi-server HLS
 * engine — zero download sites, zero popups, real-time speed/ETA, and
 * adaptive high-concurrency segment assembly into a single playable MP4.
 */
export default function DownloadSheet({
  open,
  onClose,
  title,
  ids,
  ep,
  lang,
  activeId,
  activeStream,
  routePath,
  poster,
  onChangeEpisode,
}: DownloadSheetProps) {
  const push = useToasts((s) => s.push);
  const downloadPrefs = usePlayerSettings((s) => s.downloads);
  const setDownloadPrefs = usePlayerSettings((s) => s.setDownloads);
  const job = useDownloadStore((s) => s.active);
  const ready = useDownloadStore((s) => s.ready);
  const errorState = useDownloadStore((s) => s.error);
  const savingNative = useDownloadStore((s) => s.savingNative);
  const setSheetOpen = useDownloadStore((s) => s.setSheetOpen);
  const cancelJob = useDownloadStore((s) => s.cancelJob);
  const triggerPause = useDownloadStore((s) => s.triggerPause);
  const triggerResume = useDownloadStore((s) => s.triggerResume);
  const clearReady = useDownloadStore((s) => s.clearReady);
  const clearError = useDownloadStore((s) => s.clearError);
  const setSavingNative = useDownloadStore((s) => s.setSavingNative);

  const error = errorState?.message ?? null;
  const diagnostics = errorState?.diagnostics ?? [];
  const savingFile = savingNative?.fileName ?? null;
  const savingPercent = savingNative?.percent ?? null;

  const [copied, setCopied] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ id: string; percent: number | null } | null>(null);
  const [audio, setAudio] = useState<StreamLang>(lang);
  const [tracks, setTracks] = useState<SubtitleTrack[]>([]);
  const [subtitleUrl, setSubtitleUrl] = useState<string>("none");
  const [clip, setClip] = useState(false);
  const [clipStart, setClipStart] = useState(0);
  const [clipEnd, setClipEnd] = useState(60);
  const [duration, setDuration] = useState<number | null>(null);
  const [qualities, setQualities] = useState<QualityOption[]>([]);
  const [resolvedStream, setResolvedStream] = useState<DirectStreamResult | null>(null);
  const [autoUrl, setAutoUrl] = useState<string | null>(null);
  const [autoHeight, setAutoHeight] = useState<number | null>(null);
  const [probing, setProbing] = useState(false);
  const [native, setNative] = useState<boolean | null>(null);
  const [quality, setQuality] = useState<number | null>(null);
  const [hint, setHint] = useState<NetworkHint>({});
  const [resumableCheckpoint, setResumableCheckpoint] = useState<DownloadCheckpoint | null>(null);
  const [showP2pDrop, setShowP2pDrop] = useState(false);
  const pickedRef = useRef(false);
  const lastSaveRef = useRef(0);

  /* Inform the global store when the sheet is open so the floating mini-bar hides while open. */
  useEffect(() => {
    setSheetOpen(open);
    return () => setSheetOpen(false);
  }, [open, setSheetOpen]);

  /* Lazily pre-warm the remux Web Worker & mux.js chunk as soon as DownloadSheet opens
     so clicking Download dispatches segment 0 in < 200 ms without touching initial bundle size.
     Skipped on Android when the 100% native engine handles downloads & remuxing natively. */
  useEffect(() => {
    if (!open || isNativeEpisodeEngineAvailable()) return;
    void prewarmRemuxWorker();
  }, [open]);

  /* Check for an existing interrupted download checkpoint for this episode. */
  useEffect(() => {
    if (!open) {
      setResumableCheckpoint(null);
      return;
    }
    let alive = true;
    const cpId = buildCheckpointId({
      malId: ids.malId,
      aniListId: ids.aniListId,
      ep,
      lang: audio,
      quality: quality ?? autoHeight,
      range: clip ? boundWindow(clipStart, clipEnd, duration) : null,
    });
    void loadCheckpoint(cpId).then((cp) => {
      if (!alive) return;
      if (cp && cp.totalUnits > 0 && countBits(cp.completedBitmap, cp.totalUnits) > 0) {
        setResumableCheckpoint(cp);
      } else {
        setResumableCheckpoint(null);
      }
    });
    return () => {
      alive = false;
    };
  }, [open, ids.malId, ids.aniListId, ep, audio, quality, autoHeight, clip, clipStart, clipEnd, duration]);

  const rows = useMemo<Row[]>(() => {
    const list: Row[] = [];
    for (const server of STREAM_SERVERS) {
      if (!server.langs.includes(audio)) continue;
      const url = server.build(ids, ep, audio);
      if (!url) continue;
      list.push({
        id: server.id,
        label: server.label,
        url,
        host: hostLabel(url),
        saveable: canSaveDirectly(url),
      });
    }
    if (activeId) list.sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId));
    return list;
  }, [ids, ep, audio, activeId]);

  const embedFor = useCallback(
    (track: StreamLang) => {
      const buildable = STREAM_SERVERS.filter((server) => server.langs.includes(track))
        .map((server) => ({ id: server.id, url: server.build(ids, ep, track) }))
        .filter((entry): entry is { id: string; url: string } => Boolean(entry.url) && canSaveEpisode(entry.url));
      if (!buildable.length) return null;
      const active = buildable.find((entry) => entry.id === activeId);
      return active ?? buildable[0];
    },
    [ids, ep, activeId]
  );

  const hasIds = Boolean(ids.malId || ids.aniListId);
  const embed = useMemo(() => embedFor(audio), [embedFor, audio]);
  const canDownload = Boolean(embed || resolvedStream || (activeStream && audio === lang) || hasIds);

  /* Reset transient sheet UI per opening without touching active/ready global downloads */
  useEffect(() => {
    if (!open) return;
    setCopied(null);
    setProgress(null);
    setAudio(lang);
    setClip(false);
    setClipStart(0);
    setClipEnd(60);
    setDuration(null);
    setQualities([]);
    setResolvedStream(null);
    setAutoUrl(null);
    setNative(null);
    setAutoHeight(null);
    setQuality(null);
    pickedRef.current = false;
    setHint(readNetworkHint());
    setSubtitleUrl("none");
    if (!useDownloadStore.getState().active) {
      clearError();
    }
  }, [open, lang, ep, clearError]);

  /* Instant stream probe: reuse the active player's direct stream when
     matching language, otherwise resolve via fast server-side race. */
  useEffect(() => {
    if (!open || !hasIds) {
      setTracks([]);
      setProbing(false);
      return;
    }
    const controller = createAbortController();
    let alive = true;

    const applyQualitySelection = (
      nextQualities: QualityOption[],
      nextAutoUrl: string | null,
      nextAutoHeight: number | null
    ) => {
      setQualities(nextQualities);
      setAutoUrl(nextAutoUrl);
      setAutoHeight(nextAutoHeight);
      if (!pickedRef.current && nextQualities.length > 0) {
        const availableHeights = nextQualities.map((option) => option.height);
        if (
          downloadPrefs.defaultQuality !== "auto" &&
          availableHeights.includes(downloadPrefs.defaultQuality)
        ) {
          setQuality(downloadPrefs.defaultQuality);
        } else {
          setQuality(suggestHeight(readNetworkHint(), availableHeights));
        }
      }
    };

    // 0ms synchronous cache hit when opening DownloadSheet for the actively playing stream!
    const syncStream = activeStream && audio === lang ? activeStream : null;
    const syncCachedMaster = syncStream ? getCachedMasterManifest(syncStream.playlist) : null;
    const syncVariants = syncCachedMaster?.variants?.length
      ? syncCachedMaster.variants
      : syncStream?.variants?.length
        ? syncStream.variants
        : null;
    const hasSyncQualities = Boolean(syncStream && syncVariants?.length);
    const hasSyncDuration = Boolean(syncCachedMaster?.duration && syncCachedMaster.duration > 1);
    if (syncStream) {
      setResolvedStream(syncStream);
      const syncTracks = syncStream.tracks ?? [];
      setTracks(syncTracks);
      const preferredSub = pickSubtitleTrack(syncTracks, audio);
      setSubtitleUrl(
        downloadPrefs.includeSubtitles && audio === "sub" && preferredSub ? preferredSub.url : "none"
      );
    }
    if (syncStream && syncVariants?.length) {
      const syncQualities = variantsToDownloadQualities(syncVariants);
      const preferred =
        syncQualities.find((q) => (q.height ?? 0) <= 1080) ?? syncQualities[syncQualities.length - 1] ?? null;
      applyQualitySelection(syncQualities, preferred?.url ?? null, preferred?.height ?? null);
      if (hasSyncDuration && syncCachedMaster?.duration) {
        const seconds = Math.round(syncCachedMaster.duration);
        setDuration(seconds);
        setClipEnd((current) => boundWindow(0, current, seconds).end);
      }
      setProbing(false);
    } else if (syncStream && syncStream.playlist) {
      // Even before multi-rendition variants arrive, seed the active playlist URL
      // so clicking Download never stalls on "Preparing quality…".
      setAutoUrl(syncStream.playlist);
      setProbing(true);
      setQualities([]);
    } else {
      setProbing(true);
      setQualities([]);
      setAutoUrl(null);
      setResolvedStream(null);
    }

    // If we already have both qualities and duration synchronously from the active
    // player, skip redundant network probing altogether (0ms ready).
    if (hasSyncQualities && hasSyncDuration) {
      return () => {
        alive = false;
        controller.abort();
      };
    }

    const transport = createTransport({
      signal: controller.signal,
      preferProxy: (url) => hostNeedsRelay(url) || /\/stream\/getSources/i.test(url),
    });

    (async () => {
      let stream: DirectStreamResult | null = null;
      if (syncStream) {
        stream = syncStream;
      } else {
        const outcome = await raceDirectStreams({
          ids,
          ep,
          lang: audio,
          preferredId: activeId,
          signal: controller.signal,
          timeoutMs: 7_000,
        });
        stream = outcome.winner;
      }

      if (!stream && embed?.url && !controller.signal?.aborted) {
        try {
          const started = Date.now();
          const direct = await resolveStream(embed.url, {
            fetchImpl: transport.fetch,
            signal: controller.signal,
          });
          if (direct?.playlist) {
            stream = {
              sourceId: embed.id,
              label: embed.id,
              method: "page",
              playlist: direct.playlist,
              tracks: direct.tracks,
              intro: direct.intro ?? null,
              outro: direct.outro ?? null,
              resolvedMs: Date.now() - started,
            };
          }
        } catch {
          // Leave stream null if direct client-side resolution also fails
        }
      }

      if (!alive) return;
      if (!stream) {
        setTracks([]);
        setProbing(false);
        return;
      }

      setResolvedStream(stream);
      const found = stream.tracks ?? [];
      setTracks(found);
      const preferredSub = pickSubtitleTrack(found, audio);
      setSubtitleUrl(
        downloadPrefs.includeSubtitles && audio === "sub" && preferredSub ? preferredSub.url : "none"
      );

      const probe = await probeMedia(stream.playlist, {
        fetchImpl: transport.fetch,
        signal: controller.signal,
        maxHeight: 1080,
        onQualities: (earlyQualities, earlyAutoUrl, earlyAutoHeight) => {
          if (!alive) return;
          applyQualitySelection(earlyQualities, earlyAutoUrl, earlyAutoHeight);
          setProbing(false);
        },
      });
      if (!alive) return;
      applyQualitySelection(probe.qualities, probe.autoUrl, probe.autoHeight);
      const seconds = probe.duration ? Math.round(probe.duration) : 0;
      if (seconds > 1) {
        setDuration(seconds);
        setClipEnd((current) => boundWindow(0, current, seconds).end);
      }
      setProbing(false);
    })().catch(() => {
      if (alive) {
        setTracks([]);
        setProbing(false);
      }
    });

    return () => {
      alive = false;
      controller.abort();
    };
  }, [
    open,
    hasIds,
    ids,
    ep,
    audio,
    lang,
    activeId,
    activeStream,
    embed,
    downloadPrefs.defaultQuality,
    downloadPrefs.includeSubtitles,
  ]);

  const chosenQuality = useMemo(() => {
    if (!qualities.length) return null;
    if (quality !== null) return qualities.find((option) => option.height === quality) ?? null;
    return qualities.find((option) => option.height === autoHeight) ?? null;
  }, [qualities, quality, autoHeight]);

  const estimateBytes =
    chosenQuality && duration ? Math.round((chosenQuality.bandwidth * duration) / 8) : null;

  const suggested = useMemo(
    () => suggestHeight(hint, qualities.map((option) => option.height)),
    [hint, qualities]
  );
  const suggestedLabel = useMemo(
    () => qualities.find((option) => option.height === suggested)?.label ?? null,
    [qualities, suggested]
  );

  const connectionEta = useMemo(() => {
    const mbps = hintMbps(hint);
    if (!mbps || !estimateBytes) return null;
    return etaFor(estimateBytes, (mbps * 1_000_000) / 8);
  }, [hint, estimateBytes]);

  /* Check if the server-side /api/episode background builder is available */
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const controller = createAbortController();
    fetch(mediaRelayApiUrl("/api/episode?probe=1"), {
      signal: controller.signal,
      credentials: isCrossOriginMediaRelay() ? "omit" : "same-origin",
    })
      .then(async (response) => {
        const type = response.headers.get("content-type") ?? "";
        if (!alive) return;
        if (!response.ok || !/json/i.test(type)) {
          setNative(false);
          return;
        }
        const body = (await response.json()) as { ok?: boolean };
        if (alive) setNative(body.ok === true);
      })
      .catch(() => {
        if (alive) setNative(false);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [open]);

  const subtitleOptions = useMemo(() => {
    const list = tracks.map((track) => ({ value: track.url, label: track.label }));
    return [{ value: "none", label: "No subtitles" }, ...list];
  }, [tracks]);

  const mediaUrl = useMemo(() => {
    if (!autoUrl) return null;
    if (quality === null) return autoUrl;
    return qualities.find((option) => option.height === quality)?.url ?? autoUrl;
  }, [autoUrl, quality, qualities]);

  const range = useMemo(() => {
    if (!clip) return null;
    const window = boundWindow(clipStart, clipEnd, duration);
    return window.end > window.start ? window : null;
  }, [clip, clipStart, clipEnd, duration]);

  const nativeHref = useMemo(() => {
    if (!mediaUrl) return null;
    const params = new URLSearchParams({ u: mediaUrl, name: fileStem(title, { ep, lang: audio }) });
    if (range) {
      params.set("from", String(range.start));
      params.set("to", String(range.end));
    }
    if (subtitleUrl !== "none") params.set("sub", subtitleUrl);
    return mediaRelayApiUrl(`/api/episode?${params.toString()}`);
  }, [mediaUrl, title, ep, audio, range, subtitleUrl]);

  const nativeSubtitleHref = useMemo(() => {
    if (!nativeHref || subtitleUrl === "none") return null;
    return `${nativeHref}&only=vtt`;
  }, [nativeHref, subtitleUrl]);

  const saveableCount = rows.filter((row) => row.saveable).length;

  const start = useCallback(async () => {
    if (!canDownload || job || (clip && !range)) return;
    let fsaHandle: FileSystemFileHandleLike | null = null;
    const isWebDriver =
      typeof navigator !== "undefined" &&
      Boolean((navigator as Navigator & { webdriver?: boolean }).webdriver);
    if (!isNativeDownloaderAvailable() && !isWebDriver && supportsFileSystemAccess()) {
      const stem = fileStem(title, { ep, lang: audio });
      const suggested = `${stem}${range ? " - clip" : ""}.mp4`;
      const picked = await promptSaveFileHandle(suggested, "video/mp4");
      if (picked.status === "cancelled") return;
      if (picked.status === "ok") fsaHandle = picked.handle;
    }
    await startEpisodeDownload({
      title,
      ids,
      ep,
      audio,
      lang,
      activeId,
      activeStream,
      resolvedStream,
      embed,
      mediaUrl,
      quality,
      autoHeight,
      range,
      subtitleUrl: subtitleUrl === "none" ? null : subtitleUrl,
      speedMode: downloadPrefs.speedMode,
      routePath: routePath ?? null,
      poster: poster ?? null,
      fsaHandle,
      checkpoint: resumableCheckpoint,
    });
  }, [
    canDownload,
    embed,
    resolvedStream,
    ids,
    ep,
    audio,
    lang,
    activeId,
    job,
    clip,
    range,
    subtitleUrl,
    title,
    quality,
    autoHeight,
    mediaUrl,
    activeStream,
    downloadPrefs.speedMode,
    routePath,
    poster,
    resumableCheckpoint,
  ]);

  const copy = async (row: Row) => {
    try {
      await navigator.clipboard.writeText(row.url);
      setCopied(row.id);
      window.setTimeout(() => setCopied((id) => (id === row.id ? null : id)), 1600);
    } catch {
      push("Couldn't copy the link", "error", { detail: row.url });
    }
  };

  const save = async (row: Row) => {
    if (progress) return;
    setProgress({ id: row.id, percent: null });
    try {
      await saveUrl(row.url, downloadName(title, { ep, lang: audio, url: row.url }), (percent) =>
        setProgress({ id: row.id, percent })
      );
      push("Download started", "success", { detail: downloadName(title, { ep, lang: audio, url: row.url }) });
    } catch (problem) {
      push("That host can't be saved from here", "error", {
        detail: problem instanceof Error && problem.message ? problem.message : CROSS_ORIGIN_MESSAGE,
      });
    } finally {
      setProgress(null);
    }
  };

  const percent = job?.percent ?? null;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      eyebrow={title}
      title={`Download Episode ${ep}`}
      icon={
        <span className="icon-badge bg-white/10 text-white">
          <BsDownload size={15} />
        </span>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 text-[11.5px] leading-snug text-[var(--ink-soft)]">
            {rows.length} player{rows.length === 1 ? "" : "s"} · {audio.toUpperCase()} ·{" "}
            {SPEED_MODE_LABEL[downloadPrefs.speedMode]}
            {saveableCount > 0 ? ` · ${saveableCount} direct` : ""}
          </p>
          {onChangeEpisode && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onChangeEpisode();
              }}
              className="press inline-flex shrink-0 items-center gap-1.5 rounded-full bg-white/[0.06] px-3.5 py-2 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/10"
            >
              Change episode
            </button>
          )}
        </div>
      }
    >
      <div className="px-1">
        <div className="rounded-[18px] bg-white/[0.045] p-3.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[13px] font-semibold text-[var(--ink)]">Save the episode itself</p>
            {probing && (
              <span className="text-[10.5px] font-medium text-[var(--accent)]">Checking qualities…</span>
            )}
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--ink-soft)]">
            {canDownload
              ? "Fetched from the player into one MP4 on this device. No download site, no login, no ad page."
              : "This episode's player doesn't publish a readable stream on this track."}
          </p>

          {ready && (
            <div
              className="mt-3 rounded-[16px] border border-[var(--success)]/40 bg-[var(--success)]/[0.12] p-3.5"
              data-testid="download-ready-card"
            >
              <p className="text-[13px] font-bold text-white">
                MP4 Ready · {formatBytes(ready.bytes)}
                {ready.height ? ` · ${ready.height}p` : ""}
              </p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-white/75">
                Tap below to save the MP4 file directly to your device or share it.
              </p>
              <div className="mt-2.5 space-y-2">
                {ready.files.map((file) => (
                  <div key={file.name} className="flex items-center gap-2">
                    <a
                      href={file.url}
                      download={file.name}
                      onClick={(event) => {
                        if (isNativeDownloaderAvailable()) {
                          event.preventDefault();
                          if (savingFile) return;
                          setSavingNative({ fileName: file.name, percent: 0 });
                          void saveBlobAsync(file.blob, file.name, (pct) =>
                            setSavingNative({ fileName: file.name, percent: pct })
                          )
                            .then(() =>
                              push("Saved to Downloads", "success", { detail: file.name })
                            )
                            .catch((err) =>
                              push("Couldn't save file", "error", {
                                detail: err instanceof Error ? err.message : undefined,
                              })
                            )
                            .finally(() => {
                              setSavingNative(null);
                            });
                          return;
                        }
                        const now = Date.now();
                        if (now - lastSaveRef.current < 1000) {
                          event.preventDefault();
                          push("Saving to device", "info", { detail: "Check your Downloads." });
                          return;
                        }
                        lastSaveRef.current = now;
                      }}
                      className={`press flex min-w-0 flex-1 items-center justify-center gap-2 rounded-full px-3.5 py-2.5 text-[12.5px] font-bold transition ${
                        file.primary
                          ? "bg-[var(--success)] text-[#062015] shadow-sm hover:brightness-105"
                          : "bg-white/[0.12] text-[var(--ink)] hover:bg-white/[0.18]"
                      }`}
                    >
                      <BsDownload size={13} />
                      <span className="truncate">
                        {savingFile === file.name
                          ? savingPercent !== null
                            ? `Saving to Downloads (${savingPercent}%)…`
                            : "Saving to Downloads…"
                          : file.primary
                            ? `Save MP4 · ${file.name}`
                            : file.name}
                      </span>
                    </a>
                    <button
                      type="button"
                      aria-label={`Share ${file.name}`}
                      onClick={() => {
                        void saveWithGesture(file.blob, file.name)
                          .then((outcome) =>
                            push(outcome.via === "share" ? "Sent to the share sheet" : "Saved", "success")
                          )
                          .catch(() => undefined);
                      }}
                      className="press flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/[0.1] text-[var(--ink)] transition hover:bg-white/18"
                    >
                      ↗
                    </button>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={clearReady}
                className="press mt-2 w-full rounded-full px-4 py-1.5 text-[11.5px] font-semibold text-white/65 transition hover:text-white"
              >
                Discard
              </button>
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="flex rounded-full bg-white/[0.06] p-0.5" role="group" aria-label="Audio track">
              {(["sub", "dub"] as const).map((track) => {
                const available = Boolean(embedFor(track) || hasIds);
                return (
                  <button
                    key={track}
                    type="button"
                    disabled={!available}
                    aria-pressed={audio === track}
                    onClick={() => setAudio(track)}
                    className={`press rounded-full px-3 py-1.5 text-[11.5px] font-semibold transition ${
                      audio === track
                        ? "bg-white/90 text-[#0a0b0e]"
                        : "text-[var(--ink-soft)] hover:text-white disabled:opacity-30"
                    }`}
                  >
                    {track.toUpperCase()}
                  </button>
                );
              })}
            </div>

            <div className="flex rounded-full bg-white/[0.06] p-0.5" role="group" aria-label="Length">
              {[
                { mode: false, label: "Whole episode" },
                { mode: true, label: "Clip" },
              ].map((option) => (
                <button
                  key={option.label}
                  type="button"
                  aria-pressed={clip === option.mode}
                  onClick={() => {
                    setClip(option.mode);
                    if (option.mode) {
                      const window = boundWindow(0, duration ? Math.min(duration, 60) : 60, duration);
                      setClipStart(window.start);
                      setClipEnd(window.end);
                    }
                  }}
                  className={`press rounded-full px-3 py-1.5 text-[11.5px] font-semibold transition ${
                    clip === option.mode
                      ? "bg-white/90 text-[#0a0b0e]"
                      : "text-[var(--ink-soft)] hover:text-white"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>

            <div className="flex rounded-full bg-white/[0.06] p-0.5" role="group" aria-label="Download speed mode">
              {(
                [
                  { id: "turbo", label: "Turbo" },
                  { id: "balanced", label: "Balanced" },
                  { id: "saver", label: "Saver" },
                ] as const
              ).map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  disabled={Boolean(job)}
                  aria-pressed={downloadPrefs.speedMode === mode.id}
                  onClick={() => setDownloadPrefs({ speedMode: mode.id })}
                  className={`press rounded-full px-2.5 py-1.5 text-[11px] font-semibold transition ${
                    downloadPrefs.speedMode === mode.id
                      ? "bg-white/90 text-[#0a0b0e]"
                      : "text-[var(--ink-soft)] hover:text-white disabled:opacity-40"
                  }`}
                >
                  {mode.label}
                </button>
              ))}
            </div>
          </div>

          {qualities.length === 1 && (
            <div className="mt-2.5 flex items-center justify-between rounded-full bg-white/[0.06] px-3 py-1.5 text-[11.5px]">
              <span className="font-semibold text-[var(--ink-soft)]">Quality</span>
              <span className="font-semibold text-[var(--ink)]" data-testid="download-single-quality">
                {qualities[0].label}
                {estimateBytes && duration ? ` · ~${formatBytes(estimateBytes)}` : ""}
              </span>
            </div>
          )}

          {qualities.length > 1 && (
            <label className="mt-2.5 block text-[11.5px] font-semibold text-[var(--ink-soft)]">
              Quality
              <select
                value={quality === null ? "auto" : String(quality)}
                onChange={(event) => {
                  pickedRef.current = true;
                  setQuality(event.target.value === "auto" ? null : Number(event.target.value));
                }}
                className="mt-1 w-full rounded-full bg-white/[0.06] px-3 py-2 text-[12.5px] font-medium text-[var(--ink)] outline-none"
              >
                <option value="auto" className="bg-[#14151a] text-white">
                  Auto — best available
                </option>
                {qualities.map((option) => (
                  <option
                    key={option.label}
                    value={option.height === null ? "auto" : String(option.height)}
                    className="bg-[#14151a] text-white"
                  >
                    {option.label}
                    {option.height === null ? " (bitrate only)" : ""}
                  </option>
                ))}
              </select>
              {estimateBytes ? (
                <span className="mt-1 block text-[10.5px] font-normal leading-snug text-[var(--ink-faint)]">
                  About {formatBytes(estimateBytes)} for {formatClock(duration!)} at{" "}
                  {chosenQuality?.label}
                  {connectionEta ? `, roughly ${formatClock(connectionEta)} on this connection` : ""}.
                </span>
              ) : null}
              {suggestedLabel && quality === suggested ? (
                <span className="mt-1 block text-[10.5px] font-normal leading-snug text-[var(--ink-faint)]">
                  {suggestedLabel} picked for your {hintLabel(hint) ?? "connection"} — change it
                  above any time.
                </span>
              ) : null}
            </label>
          )}

          {tracks.length > 0 && (
            <label className="mt-2.5 block text-[11.5px] font-semibold text-[var(--ink-soft)]">
              Subtitles
              <select
                value={subtitleUrl}
                onChange={(event) => setSubtitleUrl(event.target.value)}
                className="mt-1 w-full rounded-full bg-white/[0.06] px-3 py-2 text-[12.5px] font-medium text-[var(--ink)] outline-none"
              >
                {subtitleOptions.map((option) => (
                  <option key={option.value} value={option.value} className="bg-[#14151a] text-white">
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          {clip && (
            <ClipPicker
              duration={duration}
              start={clipStart}
              end={clipEnd}
              disabled={Boolean(job)}
              onChange={(window) => {
                setClipStart(window.start);
                setClipEnd(window.end);
              }}
            />
          )}

          {resumableCheckpoint && !job && (
            <p
              data-testid="download-checkpoint-badge"
              className="mt-2.5 text-[11px] font-medium text-[var(--accent)]"
            >
              Resumable checkpoint ·{" "}
              {Math.round(
                (countBits(resumableCheckpoint.completedBitmap, resumableCheckpoint.totalUnits) /
                  resumableCheckpoint.totalUnits) *
                  100
              )}
              % already saved ({formatBytes(resumableCheckpoint.bytesWritten)})
            </p>
          )}

          {/* Primary Turbo Download button: live progress, MB/s, ETA, works in
              web, iframes, and Android WebView, and auto-saves on completion. */}
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void start()}
              disabled={!canDownload || Boolean(job) || (clip && !range)}
              className="press flex flex-1 items-center justify-center gap-2 rounded-full bg-[var(--ink)] px-4 py-2.5 text-[13px] font-semibold text-[#0a0b0e] transition disabled:opacity-40"
            >
              <BsDownload size={13} />
              {job
                ? `${STAGE_LABEL[job.stage]}${percent !== null ? ` · ${percent}%` : "…"}`
                : clip && range
                  ? `Download MP4 clip · ${formatClock(range.start)}–${formatClock(range.end)}`
                  : "Download MP4"}
            </button>
            {job && job.canPause && job.stage === "downloading" && (
              <button
                type="button"
                onClick={triggerPause}
                aria-label="Pause download"
                className="press inline-flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-white/[0.09] px-3.5 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/15"
              >
                <BsPauseFill size={14} />
                Pause
              </button>
            )}
            {job && job.stage === "paused" && (
              <button
                type="button"
                onClick={triggerResume}
                aria-label="Resume download"
                className="press inline-flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-amber-300/20 px-3.5 text-[12px] font-semibold text-amber-100 transition hover:bg-amber-300/30"
              >
                <BsArrowClockwise size={13} />
                Resume
              </button>
            )}
            {job && (
              <button
                type="button"
                onClick={cancelJob}
                aria-label="Cancel download"
                className="press flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/[0.09] text-[var(--ink)] transition hover:bg-white/15"
              >
                <BsX size={18} />
              </button>
            )}
          </div>

          {native && nativeHref && !job && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <a
                href={nativeHref}
                rel="noreferrer"
                onClick={(event) => {
                  if (isNativeDownloaderAvailable()) {
                    event.preventDefault();
                    const mp4Name = `${fileStem(title, { ep, lang: audio })}${range ? " - clip" : ""}.mp4`;
                    void downloadUrlNative(nativeHref, {
                      filename: mp4Name,
                      mimeType: "video/mp4",
                    })
                      .then(() =>
                        push("Background download started", "success", {
                          detail: "Android Download Manager will notify you when the MP4 finishes.",
                        })
                      )
                      .catch((err) =>
                        push("Couldn't start background download", "error", {
                          detail: err instanceof Error ? err.message : undefined,
                        })
                      );
                    return;
                  }
                  push("Background download started", "info", {
                    detail: "Your browser manager will notify you when the MP4 finishes.",
                  });
                }}
                className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.07] px-3 py-1.5 text-[11px] font-semibold text-[var(--ink-soft)] transition hover:bg-white/14 hover:text-white"
              >
                <BsDownload size={10} />
                Server background download (.mp4)
              </a>
              {nativeSubtitleHref && (
                <a
                  href={nativeSubtitleHref}
                  onClick={(event) => {
                    if (isNativeDownloaderAvailable()) {
                      event.preventDefault();
                      const vttName = `${fileStem(title, { ep, lang: audio })}${range ? " - clip" : ""}.vtt`;
                      void downloadUrlNative(nativeSubtitleHref, {
                        filename: vttName,
                        mimeType: "text/vtt",
                      })
                        .then(() =>
                          push("Downloading subtitles", "success", { detail: vttName })
                        )
                        .catch((err) =>
                          push("Couldn't download subtitles", "error", {
                            detail: err instanceof Error ? err.message : undefined,
                          })
                        );
                    }
                  }}
                  className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.07] px-3 py-1.5 text-[11px] font-semibold text-[var(--ink-soft)] transition hover:bg-white/14 hover:text-white"
                >
                  <BsDownload size={10} />
                  Subtitles (.vtt)
                </a>
              )}
            </div>
          )}

          {job && (
            <div className="mt-2.5 rounded-[14px] bg-white/[0.05] px-3 py-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <p className="text-[12px] font-semibold text-[var(--ink)]">
                  {STAGE_LABEL[job.stage]}
                </p>
                <p className="text-[12.5px] font-bold tabular-nums text-[var(--ink)]">
                  {percent !== null ? `${percent}%` : "…"}
                </p>
              </div>
              <div
                className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/12"
                role="progressbar"
                aria-label="Download progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
              >
                <div
                  className="h-full w-full origin-left rounded-full bg-[var(--success)] transition-transform duration-300"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(1, (percent ?? 4) / 100))})` }}
                />
              </div>
              <p className="mt-1 text-[10.5px] tabular-nums text-[var(--ink-faint)]">
                {progressText(job)}
              </p>
            </div>
          )}

          {error && (
            <div className="mt-2.5">
              <p className="text-[11.5px] leading-relaxed text-[#ffb4a8]">{error}</p>
              <button
                type="button"
                onClick={() => void start()}
                className="press mt-2 inline-flex items-center gap-1.5 rounded-full bg-white/[0.08] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--ink)] transition hover:bg-white/15"
              >
                <BsArrowClockwise size={11} />
                Try again
              </button>

              {diagnostics.length > 0 && (
                <details className="mt-2.5 rounded-[12px] bg-black/25 px-2.5 py-2">
                  <summary className="cursor-pointer text-[11px] font-semibold text-[var(--ink-soft)]">
                    What was tried ({diagnostics.length})
                  </summary>
                  <ul className="mt-1.5 space-y-1">
                    {diagnostics.map((line, index) => (
                      <li key={index} className="break-all font-mono text-[10px] leading-snug text-[var(--ink-faint)]">
                        {line}
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard
                        .writeText([title, `Episode ${ep} · ${audio.toUpperCase()}`, ...diagnostics].join("\n"))
                        .then(() => push("Diagnostics copied", "success"))
                        .catch(() => undefined);
                    }}
                    className="press mt-2 rounded-full bg-white/[0.08] px-3 py-1 text-[10.5px] font-semibold text-[var(--ink)] transition hover:bg-white/15"
                  >
                    Copy diagnostics
                  </button>
                </details>
              )}
            </div>
          )}

          <p className="mt-2.5 text-[10.5px] leading-relaxed text-[var(--ink-faint)]">
            Always exported as a standard indexed MP4 with full seek table and gallery compatibility.
            Subtitles save alongside as a matching .vtt file. Clips align to clean keyframe
            boundaries so video and audio stay in sync.
          </p>

          <div className="mt-3">
            <button
              type="button"
              data-testid="toggle-p2p-drop-btn"
              onClick={() => setShowP2pDrop((v) => !v)}
              className="press w-full rounded-xl border border-white/12 bg-white/[0.06] px-3 py-2 text-[11.5px] font-semibold text-white/90 transition hover:bg-white/[0.12]"
            >
              {showP2pDrop ? "Hide Nearby P2P Episode Drop" : "Share / Receive via Nearby P2P Drop"}
            </button>
            {showP2pDrop && (
              <Suspense
                fallback={
                  <div className="mt-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-[11px] text-white/60">
                    Loading Local P2P Drop…
                  </div>
                }
              >
                <P2PEpisodeDropPanel
                  title={title}
                  ep={ep}
                  lang={audio}
                  readyFileUrl={ready?.ep === ep ? ready.files[0]?.url ?? null : null}
                  readyFileName={ready?.ep === ep ? ready.files[0]?.name ?? null : null}
                />
              </Suspense>
            )}
          </div>
        </div>

        <div className="my-3 h-px bg-white/[0.08]" />

        <p className="px-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--ink-faint)]">
          Players · {rows.length}
        </p>
        <p className="px-2 pb-2 pt-1 text-[11.5px] leading-relaxed text-[var(--ink-soft)]">
          A player page streams inside its own site, so it can't be saved from another origin — the
          download above is the file route.
        </p>

        {rows.length === 0 ? (
          <p className="px-2 py-6 text-center text-[13px] text-[var(--ink-soft)]">
            No player can build a link for this episode on the {audio.toUpperCase()} track yet.
          </p>
        ) : (
          <div className="space-y-1">
            {rows.map((row) => {
              const saving = progress?.id === row.id;
              return (
                <div
                  key={row.id}
                  className={`flex items-center gap-2.5 rounded-[16px] px-2.5 py-2 transition ${
                    row.id === activeId ? "bg-white/[0.07]" : "hover:bg-white/[0.04]"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 truncate text-[13px] font-semibold text-[var(--ink)]">
                      {row.label}
                      {row.id === activeId && (
                        <span className="shrink-0 rounded-full bg-[var(--success)]/20 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-[0.06em] text-[#a6f2c8]">
                          Playing
                        </span>
                      )}
                    </p>
                    <p className="mt-0.5 truncate text-[11px] text-[var(--ink-faint)]">
                      {row.host}
                      {row.saveable ? " · direct file" : ""}
                    </p>
                  </div>

                  {row.saveable && (
                    <button
                      type="button"
                      onClick={() => void save(row)}
                      disabled={Boolean(progress)}
                      aria-label={`Save ${row.label} as a file`}
                      className="press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white/[0.1] px-3 text-[11.5px] font-semibold text-[var(--ink)] transition hover:bg-white/[0.18] disabled:opacity-60"
                    >
                      <BsDownload size={11} />
                      {saving
                        ? progress?.percent === null || progress?.percent === undefined
                          ? "Saving…"
                          : `${progress.percent}%`
                        : "Save"}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void copy(row)}
                    aria-label={`Copy the ${row.label} link`}
                    className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--ink-soft)] transition hover:bg-white/10 hover:text-white"
                  >
                    {copied === row.id ? <BsCheck2 size={14} /> : <BsClipboard size={13} />}
                  </button>

                  <a
                    href={row.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Open ${row.label} on ${row.host}`}
                    className="press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white/[0.1] px-3 text-[11.5px] font-semibold text-[var(--ink)] transition hover:bg-white/[0.18]"
                  >
                    Open
                    <BsBoxArrowUpRight size={10} />
                  </a>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Sheet>
  );
}
