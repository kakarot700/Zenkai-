import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { createAbortController, type CompatAbortController } from "@/lib/browserCompat";
import {
  AiOutlineFullscreen,
  AiOutlineFullscreenExit,
  AiOutlineLeft,
} from "react-icons/ai";
import {
  BsCheck2,
  BsChevronLeft,
  BsChevronRight,
  BsChevronDown,
  BsDownload,
  BsArrowRight,
  BsPlayBtn,
  BsShieldCheck,
  BsThreeDotsVertical,
  BsX,
} from "react-icons/bs";
import AnimeCard from "@/components/AnimeCard";
import ErrorBoundary from "@/components/ErrorBoundary";
import Footer from "@/components/Footer";
import SectionHeader from "@/components/SectionHeader";
import ServerPicker from "@/components/ServerPicker";
import { EpisodeGrid, EpisodeList, EpisodeStrip, episodeRanges } from "@/components/EpisodePicker";
import { consumeAndroidRecoveryTimestampSec } from "@/lib/androidNativeBridge";
import { isP1Admitted } from "@/lib/networkPriority";
import { Card, GhostPill, IconBadge, LightSegmented } from "@/components/ui";
import { useResolvedGraphicsState } from "@/hooks/useGraphicsState";
import { shouldEnableFourZoneAmbilight } from "@/lib/ambientSampler";
import { readDeviceProfile } from "@/lib/downloadSpeed";
import { publishLocalPlaybackForHandoff } from "@/lib/deviceHandoff";
import useToasts from "@/lib/toast";
import { UP_NEXT_MS, saveWatchProgress } from "@/server/stream";
import { availableEpisode, availableLanguage, playerSignal, trackEpisodes } from "@/lib/playback";
const NativePlayer = lazy(() => import("@/components/NativePlayer"));
import { getCachedMasterManifest } from "@/lib/hlsManifestCache";
import { preloadHlsEngine } from "@/lib/hlsPreload";
import {
  buildNextFailedDirectIds,
  decideDirectFatalAction,
  filterAvailableBackups,
  isRelayRateLimitFatal,
  shouldScheduleDirectCooldownRetry,
  type NativeFatalInfo,
} from "@/lib/hlsRecovery";
import { directExtractorFor, isProgressiveVideoUrl } from "@/lib/nativeSource";
import { resolveMediaRelayUrl } from "@/lib/apiOrigin";
import {
  shouldPreferPlaybackRelay,
  shouldSkipRemoteRelayPrewarm,
  type HlsRuntimeWindowLike,
} from "@/lib/hlsConfig";
import { recordAutoServerSuccess } from "@/lib/autoServer";
import {
  SessionServerSwitchBudget,
  sharedServerHealthGovernor,
} from "@/lib/serverHealthGovernor";
import {
  directCandidatesFor,
  getDirectOnlyMode,
  hostNeedsRelay,
  invalidateCachedDirectStream,
  prefetchDirectStream,
  promoteHotBackup,
  raceDirectStreams,
  recordDirectFailure,
  saveDirectOnlyMode,
  type DirectStreamResult,
} from "@/lib/directStream";
import { useDownloadStore } from "@/lib/downloadStore";
import { readNetworkHint } from "@/lib/network";
import {
  buildSpoilerSafeCharactersFromMetadata,
  type SpoilerSafeSeriesData,
} from "@/lib/spoilerSafeRecap";
import { shouldPrefetchAlternateLang } from "@/lib/playerHotSwap";
import { resolveGaplessNextEpisodeSpec } from "@/lib/gaplessBinge";
import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";
import usePlayerSettings, { episodeResumeKey, getResumeTime } from "@/lib/playerSettings";
import usePerAnimePrefs, { getPerAnimePref } from "@/lib/perAnimePrefs";
import { shouldWatchAnimeHandleEscape } from "@/lib/playerControlsHelpers";
import { parseTimestampParam } from "@/lib/youtubePlayerLogic";
import { usePlaybackSource } from "@/hooks/usePlaybackSource";
import useUserList from "@/lib/userlist";
import { stripHtml } from "@/utils/text";
import {
  canGoFullscreen,
  exitFullscreen,
  exitVideoFullscreen,
  fullscreenElement,
  isVideoFullscreen,
  lockLandscape,
  prefersLandscape,
  requestFullscreen,
  requestVideoFullscreen,
  unlockOrientation,
  type VideoFullscreenCapable,
} from "@/lib/landscape";
import {
  detectUnreleasedOrTheatrical,
  getEpisodeInfos,
  getRelatedShows,
  getShow,
  type EpisodeInfo,
  type RelatedShow,
  type ShowDetail,
} from "@/server/allanime";
import {
  getAutoNext,
  getServer,
  saveAutoNext,
  type StreamLang,
} from "@/server/stream";
import { classifySourceQuality } from "@/lib/sourceQuality";
import {
  checkCamUpgradeAvailable,
  markCamUpgradeNotified,
  recordCamWatch,
} from "@/lib/camUpgradeWatchlist";

const DownloadSheet = lazy(() => import("@/components/DownloadSheet"));
const WatchPlaybackOptionsSheet = lazy(() => import("@/components/WatchPlaybackOptionsSheet"));
const EpisodeSheet = lazy(() => import("@/components/EpisodeSheet"));
const EpisodeDiscussionPulse = lazy(() => import("@/components/EpisodeDiscussionPulse"));
const ByosTheaterModal = lazy(() => import("@/components/player/ByosTheaterModal"));

const UpNextCard = memo(function UpNextCard({
  episode,
  durationMs,
  nextEpInfo,
  hideSpoilers,
  controlsVisible,
  onPlayNow,
  onDismiss,
}: {
  episode: number;
  durationMs: number;
  nextEpInfo?: EpisodeInfo;
  hideSpoilers: boolean;
  controlsVisible: boolean;
  onPlayNow: (episode: number) => void;
  onDismiss: () => void;
}) {
  const [upNextPaused, setUpNextPaused] = useState(false);
  const [upNextRemainingMs, setUpNextRemainingMs] = useState(durationMs);
  const upNextRemainingRef = useRef(durationMs);
  const onPlayNowRef = useRef(onPlayNow);
  onPlayNowRef.current = onPlayNow;

  useEffect(() => {
    upNextRemainingRef.current = durationMs;
    setUpNextRemainingMs(durationMs);
    setUpNextPaused(false);
  }, [episode, durationMs]);

  useEffect(() => {
    if (upNextPaused) return;
    let lastTick = Date.now();
    const timer = window.setInterval(() => {
      const now = Date.now();
      const elapsed = Math.max(0, now - lastTick);
      lastTick = now;
      const remaining = Math.max(0, upNextRemainingRef.current - elapsed);
      upNextRemainingRef.current = remaining;
      setUpNextRemainingMs(remaining);
      if (remaining <= 0) {
        window.clearInterval(timer);
        onPlayNowRef.current(episode);
      }
    }, 100);
    return () => window.clearInterval(timer);
  }, [episode, upNextPaused]);

  const upNextSec = Math.max(1, Math.ceil(upNextRemainingMs / 1000));

  return (
    <div
      className="watch-upnext glass-strong liquid-light"
      data-controls-visible={controlsVisible ? "true" : undefined}
      onMouseEnter={() => setUpNextPaused(true)}
      onMouseLeave={() => setUpNextPaused(false)}
      onFocus={() => setUpNextPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setUpNextPaused(false);
        }
      }}
    >
      <span
        className="watch-upnext__bar"
        style={{
          animationDuration: `${durationMs}ms`,
          animationPlayState: upNextPaused ? "paused" : "running",
        }}
        aria-hidden="true"
      />
      {!hideSpoilers && nextEpInfo?.thumbnail && (
        <img
          src={nextEpInfo.thumbnail}
          alt=""
          aria-hidden="true"
          className="watch-upnext__thumb"
          decoding="async"
        />
      )}
      <div className="min-w-0 flex-1">
        <p className="tnum text-[9.5px] font-semibold uppercase tracking-[0.14em] text-[var(--ink-faint)]">
          {upNextPaused ? "Up next · Paused" : `Up next in ${upNextSec}s`}
        </p>
        <p
          role="status"
          aria-live="polite"
          className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--ink)]"
        >
          Episode {episode}
          {!hideSpoilers && nextEpInfo?.title ? ` · ${nextEpInfo.title}` : ""}
        </p>
      </div>
      <button
        type="button"
        onClick={() => onPlayNow(episode)}
        className="glass liquid-primary press watch-upnext__play"
      >
        <BsPlayBtn size={11} />
        Play now
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Stay on this episode"
        className="watch-upnext__dismiss"
      >
        <BsX size={15} />
      </button>
    </div>
  );
});

export default function WatchAnime() {
  const { id = "", ep: epRoute } = useParams();
  const location = useLocation();
  const routeStateShow = (location.state as { show?: ShowDetail } | null)?.show ?? null;
  const initialShow =
    routeStateShow && (routeStateShow._id === id || routeStateShow.canonicalCatalogId === id)
      ? routeStateShow
      : null;

  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const push = useToasts((s) => s.push);
  const [watchProgressRatio, setWatchProgressRatio] = useState(0);
  const lastProgressUiUpdateRef = useRef(0);
  const markWatched = useUserList((s) => s.markWatched);
  const watchedMap = useUserList((s) => s.watched);

  const [show, setShow] = useState<ShowDetail | null>(initialShow);
  const [error, setError] = useState(false);
  const [showRetry, setShowRetry] = useState(0);
  const [theater, setTheater] = useState(false);
  const [byosOpen, setByosOpen] = useState(false);
  const byosObjectUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    return () => {
      for (const url of byosObjectUrlsRef.current) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      }
      byosObjectUrlsRef.current = [];
    };
  }, []);

  const [miniplayer, setMiniplayer] = useState(false);
  const [lightsOff, setLightsOff] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  /* No Fullscreen API on iOS Safari or inside some in-app browsers, so the
     player can be turned sideways by rotating the screen itself. */
  const [rotated, setRotated] = useState(false);
  const [touchScreen, setTouchScreen] = useState(false);
  /* An episode's own playlist, resolved by racing ad-free direct HLS endpoints:
     played in our own <video>, so no provider page, no ads, no redirects. */
  const [native, setNative] = useState<{
    key: string;
    episodeKey: string;
    lang: StreamLang;
    stream: DirectStreamResult;
    resumeAt?: number;
  } | null>(null);

  useEffect(() => {
    if (!native?.stream || !id) return;
    const q = classifySourceQuality({
      url: native.stream.playlist,
      label: native.stream.label,
      title: show?.name,
    });
    if (q.isCamTier) {
      recordCamWatch({
        animeId: id,
        title: show?.name ?? id,
        ep: epRoute ?? "1",
        tier: q.tier,
      });
    } else if (q.isUpgradeTarget) {
      const upgrade = checkCamUpgradeAvailable({
        animeId: id,
        ep: epRoute ?? "1",
        source: q.tier,
      });
      if (upgrade.upgraded && upgrade.entry) {
        markCamUpgradeNotified(id, epRoute ?? "1");
        push(
          `HD upgrade available! Now watching ${upgrade.entry.title} in ${upgrade.newTier} quality.`,
          "success"
        );
      }
    }
  }, [native, id, epRoute, show?.name, push]);
  const [directFailed, setDirectFailed] = useState<{ key: string; ids: string[] }>({ key: "", ids: [] });
  const [directCooldown, setDirectCooldown] = useState<{
    key: string;
    until: number;
    attempts: number;
  }>({ key: "", until: 0, attempts: 0 });
  const [directRetry, setDirectRetry] = useState(0);
  const [recoveryNotice, setRecoveryNotice] = useState<{
    epKey: string;
    message: string;
    revertLang?: StreamLang;
  } | null>(null);
  const autoSwitchedLangRef = useRef<Set<string>>(new Set());
  const offlineBlobUrlRef = useRef<string | null>(null);
  /* Strict Ad-Free Mode: never load third-party iframes unless explicitly allowed once. */
  const [directOnly, setDirectOnly] = useState<boolean>(getDirectOnlyMode);
  const [allowEmbedOnceKey, setAllowEmbedOnceKey] = useState<string | null>(null);
  const universalOwnPlayer = usePlayerSettings((s) => s.streaming.universalOwnPlayer);
  const parallelRace = usePlayerSettings((s) => s.streaming.parallelRace);
  const lastShadowProbeAtRef = useRef<number>(0);
  const refreshingStreamRef = useRef<Promise<boolean> | null>(null);
  const streamSessionGenRef = useRef<number>(0);
  const shadowProbeAbortRef = useRef<CompatAbortController | null>(null);
  const androidRecoverySecRef = useRef<number | null>(consumeAndroidRecoveryTimestampSec());
  const sessionSwitchBudgetRef = useRef<SessionServerSwitchBudget>(
    new SessionServerSwitchBudget({ governor: sharedServerHealthGovernor })
  );
  const nativeRef = useRef(native);
  nativeRef.current = native;
  const setStreaming = usePlayerSettings((s) => s.setStreaming);
  const defaultLang = usePlayerSettings((s) => s.playback.defaultLang);
  const upNextSeconds = usePlayerSettings((s) => s.playback.upNextSeconds);
  const prefetchNext = usePlayerSettings((s) => s.playback.prefetchNext);
  const ambientGlow = usePlayerSettings((s) => s.performance.ambientGlow);
  const setPerformance = usePlayerSettings((s) => s.setPerformance);
  const { liteActive: liteGlass, tier: graphicsTier, reducedMotion } = useResolvedGraphicsState();
  const fourZoneAmbilight = useMemo(
    () =>
      shouldEnableFourZoneAmbilight({
        tier: graphicsTier,
        deviceMemoryGb: readDeviceProfile().memoryGb,
        reducedMotion,
        ambientGlow,
      }),
    [graphicsTier, reducedMotion, ambientGlow]
  );
  const partyCodeParam = searchParams.get("party")?.trim() || null;
  const handlePartyCodeChange = useCallback(
    (code: string | null) => {
      const next = new URLSearchParams(searchParams);
      if (code) next.set("party", code);
      else next.delete("party");
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams]
  );
  const upNextMs = upNextSeconds * 1000 || UP_NEXT_MS;
  const androidShield = isCapacitorAndroid(
    typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : null
  );
  /* loaded, nothing playing: a hint, not a failure */
  const [slow, setSlow] = useState(false);
  const [related, setRelated] = useState<RelatedShow[]>([]);
  const [autoNext, setAutoNext] = useState<boolean>(getAutoNext());
  const [epView, setEpView] = useState<"grid" | "list">("grid");
  const [skipFiller, setSkipFiller] = useState(false);
  const [nextPrefetched, setNextPrefetched] = useState<{
    episodeKey: string;
    url: string;
    stream: DirectStreamResult;
  } | null>(null);
  const preCacheTriggeredRef = useRef<string | null>(null);
  const [epInfos, setEpInfos] = useState<Map<number, EpisodeInfo>>(new Map());
  const [epSheet, setEpSheet] = useState(false);
  const [menu, setMenu] = useState(false);
  const [download, setDownload] = useState(false);
  /* Auto-next used to cut straight to the next episode the instant a player
     reported "ended" — which lands while the last shot is still on screen and
     there is no way back. It now asks first: a short, cancellable countdown. */
  const [upNext, setUpNext] = useState<number | null>(null);
  const [liveAmbientActive, setLiveAmbientActive] = useState(false);
  const [nativeControlsVisible, setNativeControlsVisible] = useState(false);
  const upNextDismissedRef = useRef(false);
  const playerWrapRef = useRef<HTMLDivElement>(null);
  const outerAmbientGlowRef = useRef<HTMLDivElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const liveFrame = useRef<HTMLIFrameElement | null>(null);
  const recorded = useRef<string | null>(null);
  const endedPlayback = useRef<string | null>(null);
  /** Live playback second for the current (show, episode), preserved across server & SUB<->DUB switches. */
  const livePlaybackRef = useRef<{ epKey: string; sec: number }>({ epKey: "", sec: 0 });
  /** Tracks which episode already consumed a `?t=` deep-link start timestamp. */
  const consumedTimestampRef = useRef<string | null>(null);
  /** the source in use last render, so an automatic move can be explained */
  const fromSource = useRef<string | null>(null);
  /** the iframe URL whose document actually loaded */
  const loadedUrl = useRef<string | null>(null);
  /** the iframe URL that has actually played something */
  const playedUrl = useRef<string | null>(null);
  const activeStreamKeyRef = useRef<string | null>(null);
  const prevIdRef = useRef(id);
  const initialShowRef = useRef(initialShow);
  initialShowRef.current = initialShow;

  useEffect(() => {
    const wrap = playerWrapRef.current;
    const onChange = () => {
      const video = playerWrapRef.current?.querySelector("video") as VideoFullscreenCapable | null;
      const active =
        fullscreenElement() === playerWrapRef.current || isVideoFullscreen(video);
      setIsFullscreen(active);
      // Leaving full screen by the system's own gesture must hand the phone
      // back upright, or the next app opens sideways.
      if (!active) unlockOrientation();
    };
    const onVideoBegin = () => {
      setIsFullscreen(true);
    };
    const onVideoEnd = () => {
      setIsFullscreen(fullscreenElement() === playerWrapRef.current);
      unlockOrientation();
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    wrap?.addEventListener("webkitbeginfullscreen", onVideoBegin, true);
    wrap?.addEventListener("webkitendfullscreen", onVideoEnd, true);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
      wrap?.removeEventListener("webkitbeginfullscreen", onVideoBegin, true);
      wrap?.removeEventListener("webkitendfullscreen", onVideoEnd, true);
    };
  }, []);

  useEffect(() => {
    setTouchScreen(prefersLandscape());
  }, []);

  const immersed = isFullscreen || rotated;

  const leaveImmersive = useCallback(() => {
    setRotated(false);
    unlockOrientation();
    if (fullscreenElement()) void exitFullscreen();
    const video = playerWrapRef.current?.querySelector("video") as VideoFullscreenCapable | null;
    if (isVideoFullscreen(video)) exitVideoFullscreen(video);
  }, []);

  /* One control, three browsers: real full screen where it exists, native iOS
     video full screen where the container cannot go full screen, a landscape
     lock where that is offered, and a rotated screen of our own where none is
     available — rather than a button that silently does nothing. */
  const toggleFullscreen = useCallback(async () => {
    if (immersed) {
      leaveImmersive();
      return;
    }
    const el = playerWrapRef.current;
    if (!el) return;
    if (canGoFullscreen(el) && (await requestFullscreen(el))) {
      await lockLandscape();
      return;
    }
    const video = el.querySelector("video") as VideoFullscreenCapable | null;
    if (requestVideoFullscreen(video)) {
      return;
    }
    setRotated(true);
    await lockLandscape();
  }, [immersed, leaveImmersive]);

  /* Rotated mode brings its own obligations: no page scrolling behind the
     picture, Escape to get out, and no body class left behind on unmount. */
  useEffect(() => {
    if (!rotated) return;
    document.body.dataset.view = "landscape";
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") leaveImmersive();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      delete document.body.dataset.view;
    };
  }, [rotated, leaveImmersive]);

  useLayoutEffect(() => {
    const wrap = playerWrapRef.current;
    return () => {
      if (fullscreenElement()) void exitFullscreen();
      const video = wrap?.querySelector("video") as VideoFullscreenCapable | null;
      if (isVideoFullscreen(video)) exitVideoFullscreen(video);
      unlockOrientation();
    };
  }, []);

  const epParam = Number(searchParams.get("ep") ?? epRoute ?? "1");
  const requestedEp = Number.isFinite(epParam) ? epParam : 1;
  const urlStartSec = useMemo(() => parseTimestampParam(searchParams.get("t")), [searchParams]);
  const perAnimePrefsMap = usePerAnimePrefs((s) => s.prefs);
  const perAnimeLang = getPerAnimePref(perAnimePrefsMap, show?.canonicalCatalogId ?? show?._id ?? id)?.lang;
  const lang = availableLanguage(show?.episodes, searchParams.get("lang") ?? perAnimeLang ?? defaultLang);
  useEffect(() => {
    // Eagerly warm hls.js in parallel with show & stream discovery.
    void preloadHlsEngine();
    let alive = true;
    const controller = createAbortController();
    setError(false);
    if (prevIdRef.current !== id) {
      prevIdRef.current = id;
      setShow(initialShowRef.current);
      setEpInfos(new Map());
      setRelated([]);
      setNative(null);
      activeStreamKeyRef.current = null;
    }
    getShow(id, {
      signal: controller.signal,
      onRevalidate: (fresh) => {
        if (alive) setShow(fresh);
      },
    })
      .then((s) => {
        if (!alive) return;
        setShow(s);
        getRelatedShows(id).then((r) => alive && setRelated(r)).catch(() => undefined);
      })
      .catch((err) => {
        if (!alive || (err instanceof Error && err.name === "AbortError")) return;
        setError(true);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [id, showRetry]);

  const episodeList = useMemo(() => trackEpisodes(show?.episodes[lang] ?? []), [show, lang]);
  const available = availableEpisode(episodeList, requestedEp);
  const ep = available ?? requestedEp;
  const catalogId = show?.canonicalCatalogId ?? show?._id ?? id;
  const currentResumeKey = episodeResumeKey(catalogId, ep);

  /* Clear prefetched next-episode stream whenever episode, catalog, or language changes
     so stale URLs from a prior episode never pre-warm or swap back. */
  useEffect(() => {
    setNextPrefetched(null);
    preCacheTriggeredRef.current = null;
  }, [ep, catalogId, lang]);
  const hasBothTracks = Boolean(show && show.episodes.sub.length && show.episodes.dub.length);
  const altLang: StreamLang = lang === "sub" ? "dub" : "sub";
  const altEpisodeMatches = useMemo(() => {
    if (!show || !hasBothTracks || available === null) return false;
    return trackEpisodes(show.episodes[altLang]).includes(available);
  }, [show, hasBothTracks, altLang, available]);
  const watchedSet = useMemo(() => {
    const merged = new Set<number>();
    for (const num of watchedMap[`${catalogId}:sub`] ?? []) merged.add(num);
    for (const num of watchedMap[`${catalogId}:dub`] ?? []) merged.add(num);
    return merged;
  }, [watchedMap, catalogId]);
  // Canonicalize an unavailable deep link without adding a spurious Back entry.
  useEffect(() => {
    setWatchProgressRatio(0);
    lastProgressUiUpdateRef.current = 0;
  }, [catalogId, ep]);

  useEffect(() => {
    if (available !== null && (available !== epParam || lang !== (searchParams.get("lang") ?? "sub"))) {
      setSearchParams({ ep: String(available), lang }, { replace: true });
    }
  }, [available, epParam, lang, searchParams, setSearchParams]);

  /* Neighbouring episodes are "the next number that exists", not "the next row
     in a list" — a dub track that skips an episode must not strand the player. */
  const next = useMemo(() => episodeList.find((n) => n > ep) ?? null, [episodeList, ep]);
  const prev = useMemo(
    () => [...episodeList].reverse().find((n) => n < ep) ?? null,
    [episodeList, ep]
  );

  /* Titles and stills for the episode being watched, plus the current
     hundred when the list layout is in use. One request, deduplicated by the
     catalog layer. */
  useEffect(() => {
    if (!show || !episodeList.length) return;
    let alive = true;
    const ranges = episodeRanges(episodeList);
    const hit = ranges.find((r) => ep >= r.from && ep <= r.to);
    const from = epView === "list" ? hit?.from ?? episodeList[0] : ep;
    const to = epView === "list" ? hit?.to ?? episodeList[episodeList.length - 1] : ep;
    getEpisodeInfos(catalogId, from, to)
      .then((infos) => {
        if (!alive || infos.length === 0) return;
        setEpInfos((previous) => {
          const map = new Map(previous);
          infos.forEach((info) => map.set(info.num, info));
          return map;
        });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [show, ep, epView, episodeList, catalogId]);

  const setEp = useCallback(
    (num: number, nextLang: StreamLang) => {
      const sameEpisode = num === ep;
      setSearchParams(
        { ep: String(num), lang: nextLang },
        sameEpisode ? { replace: true } : undefined
      );
      if (!sameEpisode) {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    },
    [ep, setSearchParams]
  );

  const handleSwitchLangInPlace = useCallback(
    (nextLang: StreamLang) => {
      if (nextLang === lang || !show?.episodes[nextLang].length) return;
      const target = availableEpisode(trackEpisodes(show.episodes[nextLang]), ep);
      if (target === null) return;
      usePerAnimePrefs.getState().setAnimePref(catalogId, { lang: nextLang });
      setEp(target, nextLang);
    },
    [lang, show, ep, setEp, catalogId]
  );

  /* ?download=1 is how the series page hands off: the sheet belongs to the
     episode being watched, so the link lands here rather than on a poster. */
  const wantsDownload = searchParams.get("download") === "1";
  const sheetOpenRequest = useDownloadStore((s) => s.sheetOpenRequest);
  const lastSheetOpenReqRef = useRef(sheetOpenRequest);
  useEffect(() => {
    if (wantsDownload) setDownload(true);
  }, [wantsDownload]);
  useEffect(() => {
    if (sheetOpenRequest !== lastSheetOpenReqRef.current) {
      lastSheetOpenReqRef.current = sheetOpenRequest;
      setDownload(true);
    }
  }, [sheetOpenRequest]);

  const closeDownload = useCallback(() => {
    setDownload(false);
    if (searchParams.get("download") !== "1") return;
    const next = new URLSearchParams(searchParams);
    next.delete("download");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const routeAniListId = useMemo(() => {
    if (!id.startsWith("al-")) return null;
    const n = Number(id.slice(3));
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }, [id]);
  const streamEp = available ?? (routeAniListId ? requestedEp : null);
  const ids = useMemo(
    () => ({ malId: show?.malId ?? null, aniListId: show?.aniListId ?? routeAniListId }),
    [show, routeAniListId]
  );
  const { mode, activeId, results, failed, stalled, probing, selectMode, fail, allowNext, rescan } = usePlaybackSource(
    ids.malId,
    ids.aniListId,
    streamEp,
    lang,
    universalOwnPlayer || directOnly
  );
  const activeServer = activeId ? getServer(activeId) : null;
  const embedUrl = streamEp !== null && activeServer ? activeServer.build(ids, streamEp, lang) : null;
  const scanning = streamEp !== null && !activeServer && probing;

  /* There is no sandbox on this frame, on purpose: the sources detect it and
     refuse to start, and a picture that plays beats a popup that does not
     happen. Everything that holds the frame to account is below — the load
     deadlines, the playback deadline and the signal check. */
  const loadDeadline = 8_000;
  const playDeadline = 12_000;
  const attemptKey = embedUrl ?? "";
  const attemptKeyRef = useRef(attemptKey);
  attemptKeyRef.current = attemptKey;

  /* Multi-source ad-free direct stream engine:
     In Auto-pilot (or whenever a direct-capable server is pinned, or Strict
     Ad-Free Mode is active), race MegaPlay + MegaVid server endpoints across
     MAL & AniList IDs concurrently so the fastest playable zero-ad HLS stream
     wins in ~60–300 ms without ever touching an ad-filled iframe. */
  const episodeDirectKey = JSON.stringify([ids.malId, ids.aniListId, streamEp, lang]);
  const episodeSessionKey = `${catalogId}:${streamEp ?? ep}`;
  sessionSwitchBudgetRef.current.syncSession(episodeSessionKey);
  const failedDirectIds = useMemo(() => {
    const stateFailed = directFailed.key === episodeDirectKey ? directFailed.ids : [];
    return sessionSwitchBudgetRef.current.mergeExcludedIds(stateFailed);
  }, [directFailed, episodeDirectKey]);
  const pinnedNonDirect =
    mode !== "auto" && !directExtractorFor(mode) && !directOnly && !universalOwnPlayer;
  const remainingDirectCandidates = useMemo(
    () =>
      streamEp === null
        ? []
        : directCandidatesFor(ids, streamEp, lang, {
            preferredId: mode !== "auto" ? mode : null,
            excludeIds: failedDirectIds,
          }),
    [ids, streamEp, lang, mode, failedDirectIds]
  );
  const wantsDirect = Boolean(
    streamEp !== null &&
      !pinnedNonDirect &&
      (remainingDirectCandidates.length > 0 || directOnly)
  );
  const MAX_AUTO_DIRECT_RETRIES = 2;
  const DIRECT_RETRY_COOLDOWN_MS = 5_000;
  const directCooldownActive =
    directCooldown.key === episodeDirectKey &&
    (directCooldown.attempts >= MAX_AUTO_DIRECT_RETRIES || directCooldown.until > 0);
  const unreleasedStatus = useMemo(() => detectUnreleasedOrTheatrical(show), [show]);
  const directExhausted =
    unreleasedStatus.unreleased ||
    directCooldownActive ||
    (wantsDirect && remainingDirectCandidates.length === 0);
  const nativeEpisodeKey = JSON.stringify([id, streamEp]);
  // Key strictly on playback identity (id, ep, lang, mode, failedDirectIds, retry) —
  // NEVER on ids.malId/aniListId or layout state (theater/miniplayer) so metadata
  // hydration or layout toggles keep the live <NativePlayer> mounted with zero re-racing.
  const nativeMetaKey = JSON.stringify([id, streamEp, lang, mode, failedDirectIds, directRetry]);
  const isSameEpisodeLangSwap = Boolean(
    native &&
      native.episodeKey === nativeEpisodeKey &&
      native.lang !== lang &&
      wantsDirect &&
      !directExhausted
  );
  const isLocalNative =
    native?.stream.sourceId === "offline-copy" || native?.stream.sourceId === "byos-theater";
  const nativeActive = Boolean(
    native && (native.key === nativeMetaKey || isSameEpisodeLangSwap || isLocalNative)
  );
  const nativePending = Boolean(wantsDirect && !directExhausted && !nativeActive);
  const strictBlockedEmbed = Boolean(
    directExhausted &&
      allowEmbedOnceKey !== episodeDirectKey
  );

  const NATIVE_RACE_DEADLINE = androidShield ? 16_000 : 14_000;

  // Bounded cooldown auto-retry: instead of locking out direct streams permanently
  // after a transient source race blip, re-arm direct discovery after a short
  // cooldown as long as no fallback iframe is actively playing.
  useEffect(() => {
    if (
      !shouldScheduleDirectCooldownRetry({
        cooldownKey: directCooldown.key,
        episodeDirectKey,
        cooldownUntil: directCooldown.until,
        cooldownAttempts: directCooldown.attempts,
        maxAttempts: MAX_AUTO_DIRECT_RETRIES,
        remainingCandidateCount: remainingDirectCandidates.length,
        strictBlockedEmbed,
        embedUrl,
      })
    ) {
      return;
    }

    const delayMs = Math.max(250, directCooldown.until - Date.now());
    const timer = window.setTimeout(() => {
      setDirectCooldown((prev) =>
        prev.key === episodeDirectKey ? { ...prev, until: 0 } : prev
      );
      setDirectRetry((v) => v + 1);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [
    directCooldown,
    episodeDirectKey,
    remainingDirectCandidates.length,
    strictBlockedEmbed,
    embedUrl,
  ]);

  useEffect(() => {
    if (!wantsDirect || directExhausted || streamEp === null) {
      if (native?.stream.sourceId !== "offline-copy" && native?.stream.sourceId !== "byos-theater") {
        activeStreamKeyRef.current = null;
        setNative(null);
      }
      return;
    }
    // If a direct stream is already playing for this exact episode/server/retry,
    // keep it running seamlessly when extra metadata (e.g. malId) hydrates in
    // or when layout modes (theater / miniplayer) toggle!
    if (activeStreamKeyRef.current === nativeMetaKey) return;

    let alive = true;
    const controller = createAbortController();
    setNative((prev) =>
      prev && prev.episodeKey === nativeEpisodeKey && prev.lang !== lang ? prev : null
    );

    const enterCooldown = () => {
      console.debug("[playback] direct race cooling down", { key: episodeDirectKey });
      setDirectCooldown((prev) => {
        const attempts = prev.key === episodeDirectKey ? prev.attempts + 1 : 1;
        return {
          key: episodeDirectKey,
          attempts,
          until: Date.now() + DIRECT_RETRY_COOLDOWN_MS * attempts,
        };
      });
    };

    raceDirectStreams({
      ids,
      ep: streamEp,
      lang,
      preferredId: mode !== "auto" && directExtractorFor(mode) ? mode : null,
      excludeIds: failedDirectIds,
      timeoutMs: NATIVE_RACE_DEADLINE,
      signal: controller.signal,
      bypassCache: directRetry > 0 || failedDirectIds.length > 0,
      parallelRace,
    })
      .then(({ winner }) => {
        if (!alive) return;
        if (!winner) {
          enterCooldown();
          return;
        }
        setDirectCooldown((prev) =>
          prev.key === episodeDirectKey && (prev.until !== 0 || prev.attempts !== 0)
            ? { key: episodeDirectKey, until: 0, attempts: 0 }
            : prev
        );
        loadedUrl.current = attemptKeyRef.current;
        activeStreamKeyRef.current = nativeMetaKey;
        const epKey = episodeResumeKey(catalogId, streamEp);
        let startSec = 0;
        if (androidRecoverySecRef.current && androidRecoverySecRef.current > 0) {
          startSec = androidRecoverySecRef.current;
          androidRecoverySecRef.current = null;
          consumedTimestampRef.current = epKey;
        } else if (urlStartSec && urlStartSec > 0 && consumedTimestampRef.current !== epKey) {
          consumedTimestampRef.current = epKey;
          startSec = urlStartSec;
        } else {
          const preservedSec =
            livePlaybackRef.current.epKey === epKey && livePlaybackRef.current.sec > 1
              ? livePlaybackRef.current.sec
              : getResumeTime(epKey);
          startSec = preservedSec > 1 ? preservedSec : 0;
        }
        setNative({
          key: nativeMetaKey,
          episodeKey: nativeEpisodeKey,
          lang,
          stream: winner,
          resumeAt: startSec,
        });
      })
      .catch(() => {
        if (!alive) return;
        enterCooldown();
      });

    return () => {
      alive = false;
      controller.abort();
    };
  }, [
    wantsDirect,
    directExhausted,
    nativeEpisodeKey,
    nativeMetaKey,
    episodeDirectKey,
    catalogId,
    ids,
    streamEp,
    lang,
    mode,
    failedDirectIds,
    directRetry,
    parallelRace,
    urlStartSec,
    NATIVE_RACE_DEADLINE,
  ]);

  const recordPlayback = useCallback((refreshTimestamp = false) => {
    if (!show || available === null) return;
    // Key by (catalogId, episode) rather than lang so switching server or SUB <-> DUB
    // never duplicates history or disturbs Continue Watching.
    const key = `${catalogId}:${available}`;
    if (!refreshTimestamp && recorded.current === key) return;
    recorded.current = key;
    saveWatchProgress(
      { id: catalogId, malId: show.malId, title: show.name, poster: show.thumbnail, ep: available, lang },
      refreshTimestamp ? { refreshTimestamp: true } : undefined
    );
    if (!watchedSet.has(available)) {
      markWatched(catalogId, lang, available);
    }
  }, [show, available, catalogId, lang, markWatched, watchedSet]);

  const prewarmedPlaylistRef = useRef<string | null>(null);
  const prewarmAbortRef = useRef<CompatAbortController | null>(null);
  const prewarmTimerRef = useRef<number | null>(null);
  const altPrefetchCancelRef = useRef<(() => void) | null>(null);
  const altPrefetchIdleRef = useRef<number | null>(null);
  const altPrefetchTimerRef = useRef<number | null>(null);

  const cancelAltPrefetch = useCallback(() => {
    if (altPrefetchIdleRef.current !== null && typeof window !== "undefined" && "cancelIdleCallback" in window) {
      (window as Window & { cancelIdleCallback: (handle: number) => void }).cancelIdleCallback(
        altPrefetchIdleRef.current
      );
      altPrefetchIdleRef.current = null;
    }
    if (altPrefetchTimerRef.current !== null) {
      window.clearTimeout(altPrefetchTimerRef.current);
      altPrefetchTimerRef.current = null;
    }
    altPrefetchCancelRef.current?.();
    altPrefetchCancelRef.current = null;
  }, []);

  useEffect(() => () => cancelAltPrefetch(), [id, streamEp, lang, cancelAltPrefetch]);

  const prewarmDownloadPlaylist = useCallback((playlistUrl: string | null | undefined) => {
    if (!playlistUrl || prewarmedPlaylistRef.current === playlistUrl) return;
    if (getCachedMasterManifest(playlistUrl)?.variants?.length) {
      prewarmedPlaylistRef.current = playlistUrl;
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (readNetworkHint().saveData) return;
    prewarmedPlaylistRef.current = playlistUrl;
    prewarmAbortRef.current?.abort();
    const controller = createAbortController();
    prewarmAbortRef.current = controller;
    void Promise.all([
      import("@/lib/episodeDownload"),
      import("@/lib/transport"),
    ])
      .then(([{ probeMedia }, { createTransport }]) => {
        if (controller.signal?.aborted) return;
        const transport = createTransport({
          signal: controller.signal,
          preferProxy: (url) => hostNeedsRelay(url) || /\/stream\/getSources/i.test(url),
        });
        return probeMedia(playlistUrl, {
          fetchImpl: transport.fetch,
          signal: controller.signal,
          maxHeight: 1080,
        });
      })
      .catch(() => undefined);
  }, []);

  useEffect(
    () => () => {
      if (prewarmTimerRef.current !== null) {
        window.clearTimeout(prewarmTimerRef.current);
        prewarmTimerRef.current = null;
      }
      prewarmAbortRef.current?.abort();
      prewarmAbortRef.current = null;
    },
    []
  );

  const dismissUpNext = useCallback(() => {
    upNextDismissedRef.current = true;
    setUpNext(null);
  }, []);

  const onNativePlayback = useCallback(() => {
    playedUrl.current = attemptKeyRef.current;
    setSlow(false);
    setUpNext(null);
    const key = JSON.stringify([catalogId, lang, available]);
    if (endedPlayback.current === key) {
      endedPlayback.current = null;
      upNextDismissedRef.current = false;
    }
    recordPlayback();
    // Quietly prefetch the next episode's direct stream so switching episodes is instant.
    if (prefetchNext && next !== null) prefetchDirectStream(ids, next, lang);
    // Quietly prefetch the alternate language (Sub <-> Dub) for the active episode during idle
    // after first-frame playback, gated on both tracks existing, online status, and !saveData.
    if (
      streamEp !== null &&
      shouldPrefetchAlternateLang({
        hasBothTracks,
        altEpisodeMatches,
        online: typeof navigator === "undefined" || navigator.onLine !== false,
        saveData: Boolean(readNetworkHint().saveData),
      })
    ) {
      cancelAltPrefetch();
      const runAltPrefetch = () => {
        altPrefetchIdleRef.current = null;
        altPrefetchTimerRef.current = null;
        altPrefetchCancelRef.current = prefetchDirectStream(ids, streamEp, altLang);
      };
      const win = typeof window !== "undefined" ? window : null;
      if (win && typeof win.requestIdleCallback === "function") {
        altPrefetchIdleRef.current = win.requestIdleCallback(runAltPrefetch, { timeout: 2_500 });
      } else if (win) {
        altPrefetchTimerRef.current = win.setTimeout(runAltPrefetch, 900);
      }
    }
    // Download quality metadata is now populated for free from `/api/source` and
    // `NativePlayer` HLS manifest parsing via `hlsManifestCache`, so we no longer
    // fire a 600ms speculative download probe that competes with active playback.
  }, [
    recordPlayback,
    prefetchNext,
    next,
    ids,
    lang,
    streamEp,
    hasBothTracks,
    altEpisodeMatches,
    altLang,
    cancelAltPrefetch,
  ]);

  const onNativeOutroStart = useCallback(() => {
    if (autoNext && next !== null && !upNextDismissedRef.current) {
      setUpNext(next);
    }
  }, [autoNext, next]);

  const onNativeEnded = useCallback(() => {
    const key = JSON.stringify([catalogId, lang, available]);
    recordPlayback();
    endedPlayback.current = key;
    if (autoNext && next !== null && !upNextDismissedRef.current) setUpNext(next);
  }, [autoNext, next, recordPlayback, catalogId, lang, available]);

  /**
   * Direct CDN failed fatally: first try <100ms instant hot-standby failover at
   * the exact playback timestamp before ever triggering a full network re-race!
   */
  const onNativeFatal = useCallback(
    (resumeAtSec?: number, info?: NativeFatalInfo) => {
      const currentStream = nativeRef.current?.stream ?? native?.stream;
      const failedId = currentStream?.sourceId;
      const isRelayRateLimited = isRelayRateLimitFatal(info);
      const switchBudget = sessionSwitchBudgetRef.current;
      if (failedId && !isRelayRateLimited) {
        recordDirectFailure(failedId);
        sharedServerHealthGovernor.recordFailure(failedId);
        switchBudget.exclude(failedId);
      }

      const preservedSec =
        resumeAtSec && resumeAtSec > 1
          ? resumeAtSec
          : livePlaybackRef.current.epKey === currentResumeKey && livePlaybackRef.current.sec > 1
            ? livePlaybackRef.current.sec
            : getResumeTime(currentResumeKey);
      const effectiveResumeSec = preservedSec > 1 ? preservedSec : 0;
      if (effectiveResumeSec > 1) {
        livePlaybackRef.current = { epKey: currentResumeKey, sec: effectiveResumeSec };
      }

      const nextFailedIds = switchBudget.mergeExcludedIds(
        buildNextFailedDirectIds(failedDirectIds, failedId)
      );
      const promoted =
        !isRelayRateLimited && currentStream && switchBudget.canAutoSwitch()
          ? promoteHotBackup(currentStream, nextFailedIds)
          : null;
      const canPromote = Boolean(promoted && switchBudget.canAutoSwitch(promoted.sourceId));
      const action = decideDirectFatalAction({
        info,
        hasHotBackup: canPromote,
        failedId,
      });

      if (action === "cooldown" || (!canPromote && !switchBudget.canAutoSwitch())) {
        activeStreamKeyRef.current = null;
        if (failedId) {
          setDirectFailed({ key: episodeDirectKey, ids: nextFailedIds });
        }
        setDirectCooldown((prev) => {
          const attempts = prev.key === episodeDirectKey ? prev.attempts + 1 : 1;
          return {
            key: episodeDirectKey,
            attempts,
            until: Date.now() + DIRECT_RETRY_COOLDOWN_MS * attempts,
          };
        });
        return;
      }

      if (action === "promote-hot-backup" && promoted && switchBudget.recordAutoSwitch(failedId, promoted.sourceId)) {
        const nextMetaKey = JSON.stringify([id, streamEp, lang, mode, nextFailedIds, directRetry]);
        if (failedId) {
          setDirectFailed({ key: episodeDirectKey, ids: nextFailedIds });
        }
        activeStreamKeyRef.current = nextMetaKey;
        setNative({
          key: nextMetaKey,
          episodeKey: nativeEpisodeKey,
          lang,
          stream: promoted,
          resumeAt: effectiveResumeSec,
        });
        push(`Switched seamlessly to ${promoted.label}`, "info");
        return;
      }

      switchBudget.recordAutoSwitch(failedId, null);
      if (available !== null) invalidateCachedDirectStream(ids, available, lang);
      if (failedId) {
        setDirectFailed({ key: episodeDirectKey, ids: nextFailedIds });
      }
    },
    [native, failedDirectIds, id, streamEp, nativeEpisodeKey, mode, directRetry, available, ids, lang, episodeDirectKey, currentResumeKey, push]
  );

  const retryDirectStreams = useCallback(() => {
    sharedServerHealthGovernor.resetAll();
    sessionSwitchBudgetRef.current.resetForUserAction();
    if (available !== null) invalidateCachedDirectStream(ids, available, lang);
    setDirectFailed({ key: episodeDirectKey, ids: [] });
    setDirectCooldown({ key: episodeDirectKey, until: 0, attempts: 0 });
    setAllowEmbedOnceKey(null);
    setDirectRetry((v) => v + 1);
  }, [available, ids, lang, episodeDirectKey]);

  // Revoke any OPFS blob URL when switching episodes or unmounting.
  useEffect(() => {
    return () => {
      if (offlineBlobUrlRef.current) {
        URL.revokeObjectURL(offlineBlobUrlRef.current);
        offlineBlobUrlRef.current = null;
      }
    };
  }, [catalogId, streamEp]);

  // Zero-error direct exhaustion auto-recovery:
  // 1) Check offline downloaded copy (Zustand store / OPFS / Capacitor Android)
  // 2) Auto-switch SUB <-> DUB once if the alternate track carries this episode
  // 3) Auto-retry when the browser comes back online or every 30s in the background
  useEffect(() => {
    if (!directExhausted || streamEp === null || isLocalNative || allowEmbedOnceKey === episodeDirectKey) return;
    let alive = true;
    const altProbeController = createAbortController();
    const epTag = `${catalogId}:${streamEp}`;

    void import("@/lib/directRecovery")
      .then(({ findOfflineEpisodeCopy }) =>
        findOfflineEpisodeCopy({
          showId: catalogId,
          title: show?.name ?? "",
          ep: streamEp,
          lang,
        })
      )
      .then(async (offlineCopy) => {
        if (!alive) {
          if (offlineCopy?.revokeOnCleanup) URL.revokeObjectURL(offlineCopy.url);
          return;
        }
        if (offlineCopy) {
          if (offlineBlobUrlRef.current) {
            URL.revokeObjectURL(offlineBlobUrlRef.current);
          }
          offlineBlobUrlRef.current = offlineCopy.revokeOnCleanup ? offlineCopy.url : null;
          const offlineKey = `offline:${epTag}:${offlineCopy.url}`;
          activeStreamKeyRef.current = offlineKey;
          setNative({
            key: offlineKey,
            episodeKey: nativeEpisodeKey,
            lang: offlineCopy.lang,
            stream: {
              sourceId: "offline-copy",
              label: offlineCopy.label,
              playlist: offlineCopy.url,
              tracks: [],
              method: "page",
              resolvedMs: 1,
            },
            resumeAt:
              livePlaybackRef.current.epKey === currentResumeKey && livePlaybackRef.current.sec > 1
                ? livePlaybackRef.current.sec
                : getResumeTime(currentResumeKey),
          });
          setRecoveryNotice({
            epKey: currentResumeKey,
            message: `Playing ${offlineCopy.label.toLowerCase()}`,
          });
          return;
        }

        if (hasBothTracks && altEpisodeMatches && !autoSwitchedLangRef.current.has(epTag)) {
          autoSwitchedLangRef.current.add(epTag);
          const altResult = await raceDirectStreams({
            ids,
            ep: streamEp,
            lang: altLang,
            timeoutMs: 4_500,
            signal: altProbeController.signal,
            parallelRace,
          }).catch(() => ({ winner: null }));
          if (!alive || !altResult.winner) return;
          setRecoveryNotice({
            epKey: currentResumeKey,
            message: `${lang.toUpperCase()} stream unavailable — switched to ${altLang.toUpperCase()}`,
            revertLang: lang,
          });
          handleSwitchLangInPlace(altLang);
        }
      })
      .catch(() => undefined);

    const onOnline = () => {
      if (!alive) return;
      retryDirectStreams();
    };
    window.addEventListener("online", onOnline);

    // Anti-thrash exponential cooldown retry: instead of blindly wiping all
    // cooldowns every 30s, schedule a single timer for the earliest cooling-down
    // server whose exponential backoff (30s -> 60s -> 180s -> 600s) expires,
    // and also wake immediately when returning to a visible tab.
    let cooldownWakeTimer: number | null = null;
    const wakeCoolingServers = () => {
      if (!alive) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      sessionSwitchBudgetRef.current.unexcludeExpired();
      const stillCooling = failedDirectIds.filter((sid) =>
        sharedServerHealthGovernor.isCoolingDown(sid)
      );
      setDirectFailed({ key: episodeDirectKey, ids: stillCooling });
      setDirectCooldown({ key: episodeDirectKey, until: 0, attempts: 0 });
      setDirectRetry((v) => v + 1);
    };
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        const nextAt = sharedServerHealthGovernor.nextEligibleAt(failedDirectIds);
        if (nextAt !== null && nextAt <= Date.now()) {
          wakeCoolingServers();
        }
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (!unreleasedStatus.unreleased) {
      const nextAt = sharedServerHealthGovernor.nextEligibleAt(failedDirectIds);
      const wakeDelayMs = nextAt !== null ? Math.max(1_000, nextAt - Date.now()) : 60_000;
      cooldownWakeTimer = window.setTimeout(wakeCoolingServers, wakeDelayMs);
    }

    return () => {
      alive = false;
      altProbeController.abort();
      window.removeEventListener("online", onOnline);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (cooldownWakeTimer !== null) window.clearTimeout(cooldownWakeTimer);
    };
  }, [
    directExhausted,
    unreleasedStatus.unreleased,
    failedDirectIds,
    streamEp,
    isLocalNative,
    allowEmbedOnceKey,
    episodeDirectKey,
    catalogId,
    lang,
    altLang,
    hasBothTracks,
    altEpisodeMatches,
    nativeEpisodeKey,
    currentResumeKey,
    handleSwitchLangInPlace,
    retryDirectStreams,
    parallelRace,
    ids,
    show?.name,
  ]);

  const handleSelectServer = useCallback(
    (nextServer: string) => {
      sessionSwitchBudgetRef.current.resetForUserAction();
      setDirectFailed({ key: episodeDirectKey, ids: [] });
      setDirectCooldown({ key: episodeDirectKey, until: 0, attempts: 0 });
      setAllowEmbedOnceKey(null);
      selectMode(nextServer);
    },
    [episodeDirectKey, selectMode]
  );

  const handleRescan = useCallback(() => {
    sessionSwitchBudgetRef.current.resetForUserAction();
    if (available !== null) invalidateCachedDirectStream(ids, available, lang);
    setDirectFailed({ key: episodeDirectKey, ids: [] });
    setDirectCooldown({ key: episodeDirectKey, until: 0, attempts: 0 });
    setAllowEmbedOnceKey(null);
    setDirectRetry((v) => v + 1);
    rescan();
  }, [available, ids, lang, episodeDirectKey, rescan]);

  useEffect(() => {
    if (!embedUrl || nativeActive || nativePending || strictBlockedEmbed) return;
    const origin = new URL(embedUrl).origin;
    const frame = iframeRef.current;
    if (!frame) return;
    const onMessage = (event: MessageEvent) => {
      if (frame !== iframeRef.current || event.source !== frame.contentWindow || event.origin !== origin) return;
      const signal = playerSignal(event.data);
      if (!signal) return;
      if (signal === "error") { fail(); return; }
      liveFrame.current = frame;
      if (signal === "played") {
        playedUrl.current = attemptKey;
        if (activeId) recordAutoServerSuccess(activeId, 500);
      }
      const key = JSON.stringify([catalogId, lang, available]);
      const isRewatch = signal === "played" && endedPlayback.current === key;
      if (isRewatch) {
        recorded.current = null;
        endedPlayback.current = null;
        setUpNext(null);
      }
      if (signal === "played" || signal === "ended") recordPlayback(isRewatch);
      if (signal === "ended") endedPlayback.current = key;
      if (signal === "ended" && autoNext && next !== null) setUpNext(next);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [embedUrl, attemptKey, activeId, autoNext, next, fail, recordPlayback, catalogId, lang, available, nativeActive, nativePending, strictBlockedEmbed]);

  useEffect(() => {
    const frame = iframeRef.current;
    if (!frame || !activeServer?.signals || nativeActive || nativePending || strictBlockedEmbed) return;
    const timer = window.setTimeout(() => {
      if (iframeRef.current === frame && liveFrame.current !== frame) fail();
    }, loadDeadline);
    return () => window.clearTimeout(timer);
  }, [attemptKey, embedUrl, mode, activeServer, loadDeadline, fail, nativeActive, nativePending, strictBlockedEmbed]);

  useEffect(() => {
    if (!embedUrl || activeServer?.signals || nativeActive || nativePending || strictBlockedEmbed) return;
    const timer = window.setTimeout(() => {
      if (loadedUrl.current !== attemptKey) fail();
    }, loadDeadline);
    return () => window.clearTimeout(timer);
  }, [attemptKey, embedUrl, activeServer, loadDeadline, fail, nativeActive, nativePending, strictBlockedEmbed]);

  useEffect(() => {
    if (!embedUrl || !activeServer || nativeActive || nativePending || strictBlockedEmbed) return;
    const timer = window.setTimeout(() => {
      if (playedUrl.current === attemptKey) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (mode === "auto" && !stalled) {
        fail();
      } else {
        setSlow(true);
      }
    }, playDeadline);
    return () => window.clearTimeout(timer);
  }, [attemptKey, embedUrl, activeServer, playDeadline, mode, stalled, fail, nativeActive, nativePending, strictBlockedEmbed]);

  /* Moving to another source on its own must not look like a glitch: name the
     one that did not play and the one taking over. */
  useEffect(() => {
    const previous = fromSource.current;
    fromSource.current = activeId;
    if (!previous || !activeId || previous === activeId) return;
    if (mode !== "auto") return;
    push(`${getServer(previous).label} had no playback here — switched to ${getServer(activeId).label}`, "info");
  }, [activeId, mode, push]);

  /* Episodes without leaving the page: N/P, plus T/I when NativePlayer isn't
     already handling keyboard shortcuts on window. */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable=true], dialog[open]")) return;
      const key = event.key.toLowerCase();
      if (key === "n" && !event.shiftKey && next) {
        event.preventDefault();
        setEp(next, lang);
      } else if (key === "p" && !event.shiftKey && prev) {
        event.preventDefault();
        setEp(prev, lang);
      } else if (!nativeActive && key === "t") {
        event.preventDefault();
        setMiniplayer(false);
        setTheater((value) => !value);
      } else if (!nativeActive && key === "i" && !immersed) {
        event.preventDefault();
        setTheater(false);
        setMiniplayer((value) => !value);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [next, prev, lang, setEp, nativeActive, immersed]);

  /* Invalidate in-flight shadow probes whenever the episode, language, or source changes. */
  useEffect(() => {
    streamSessionGenRef.current += 1;
    shadowProbeAbortRef.current?.abort();
    shadowProbeAbortRef.current = null;
    return () => {
      streamSessionGenRef.current += 1;
      shadowProbeAbortRef.current?.abort();
      shadowProbeAbortRef.current = null;
    };
  }, [id, ep, lang, native?.stream.sourceId]);

  const recapSeriesData = useMemo<SpoilerSafeSeriesData | null>(() => {
    if (!show) return null;
    return {
      seriesId: catalogId,
      seriesTitle: show.name,
      episodes: Array.from(epInfos.entries())
        .filter(([num]) => num < ep)
        .map(([num, info]) => ({
          episode: num,
          title: info.title || `Episode ${num}`,
          summary: info.description ? stripHtml(info.description) : "",
          keyEvents: [],
        })),
      characters: buildSpoilerSafeCharactersFromMetadata(show.characters, ep),
    };
  }, [show, catalogId, epInfos, ep]);

  useEffect(() => {
    if (upNext != null && upNext === ep) {
      setUpNext(null);
    }
  }, [upNext, ep]);

  useEffect(() => {
    setUpNext(null);
    upNextDismissedRef.current = false;
  }, [ep, lang]);

  /* Escape unwinds the most recent thing first: the up-next offer, then miniplayer,
     then the two immersive modes. Closing a sheet is handled by the dialog itself. */
  useEffect(() => {
    if (!theater && !miniplayer && !lightsOff && upNext == null) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        !shouldWatchAnimeHandleEscape({
          key: event.key,
          defaultPrevented: event.defaultPrevented,
          hasFullscreen: Boolean(document.fullscreenElement),
          hasOpenDialog: Boolean(document.querySelector("dialog[open]")),
          hasPlayerOverlay: Boolean(document.querySelector('[data-player-overlay="true"]')),
        })
      ) {
        return;
      }
      if (upNext != null) dismissUpNext();
      else if (miniplayer) setMiniplayer(false);
      else if (theater) setTheater(false);
      else setLightsOff(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [theater, miniplayer, lightsOff, upNext, dismissUpNext]);

  /** Synopsis as plain text — cached responses may still hold raw HTML. */
  const description = useMemo(() => stripHtml(show?.description), [show]);
  const episodeTitle = epInfos.get(ep)?.title ?? null;

  const transport = (
    <div data-tour="watch-transport" className="mt-3 flex items-stretch gap-2">
      <div className="glass watch-transport">
        <button
          type="button"
          onClick={() => prev && setEp(prev, lang)}
          disabled={!prev}
          aria-label={prev ? `Previous episode, episode ${prev}` : "No previous episode"}
          className="watch-transport__step"
        >
          <BsChevronLeft size={14} />
          <span className="watch-transport__label">Prev</span>
        </button>
        <span className="watch-transport__seam" aria-hidden="true" />

        <button
          type="button"
          onClick={() => setEpSheet(true)}
          className="watch-transport__ep"
          aria-haspopup="dialog"
          aria-expanded={epSheet}
          aria-label={`Episode ${ep} of ${episodeList.length}. Open the episode list`}
        >
          <span>
            <span className="narrow-hide">Episode {ep}</span>
            <span className="narrow-only">Ep {ep}</span>
          </span>
          <small>
            <span className="narrow-hide">of {episodeList.length || "—"}</span>
            <span className="narrow-only">/ {episodeList.length || "—"}</span>
          </small>
          <BsChevronDown size={10} className="watch-transport__caret" />
        </button>

        <span className="watch-transport__seam" aria-hidden="true" />
        <button
          type="button"
          onClick={() => next && setEp(next, lang)}
          disabled={!next}
          aria-label={next ? `Next episode, episode ${next}` : "No next episode"}
          className="watch-transport__step"
        >
          <span className="watch-transport__label">Next</span>
          <BsChevronRight size={14} />
        </button>
      </div>

      {available !== null && (
        <ServerPicker
          ids={ids}
          ep={ep}
          lang={lang}
          mode={mode}
          activeId={activeId}
          onSelect={handleSelectServer}
          results={results ?? []}
          failed={failed}
          probing={probing}
          rescan={handleRescan}
          qualityBadge={
            native?.stream
              ? (() => {
                  const q = classifySourceQuality({
                    url: native.stream.playlist,
                    label: native.stream.label,
                    title: show?.name,
                  });
                  return q.shortLabel ? { label: q.shortLabel, tone: q.badgeTone } : null;
                })()
              : null
          }
        />
      )}

      <button
        type="button"
        onClick={() => setByosOpen(true)}
        className="glass watch-view-trigger press"
        aria-label="Open BYOS Theater and Wave 3 Adapters"
        title="Bring Your Own Stream / Local File Theater"
      >
        <BsPlayBtn size={16} className="shrink-0" aria-hidden="true" />
        <span className="watch-view-trigger__name">BYOS</span>
      </button>

      {/* Beside the transport, not on top of the episode: a button over the
          picture is a button over somebody's face. */}
      {embedUrl && (
        <button
          type="button"
          onClick={() => void toggleFullscreen()}
          className="glass watch-view-trigger press"
          aria-label={touchScreen ? "Watch in landscape" : "Full screen"}
          title={touchScreen ? "Watch in landscape" : "Full screen"}
        >
          <AiOutlineFullscreen size={16} />
          <span className="watch-view-trigger__name">
            {touchScreen ? "Landscape" : "Full screen"}
          </span>
        </button>
      )}
    </div>
  );

  const nextTitle = next ? (epInfos.get(next)?.title ?? null) : null;
  const episodeHint = next
    ? `Up next · Episode ${next}${nextTitle ? ` — ${nextTitle}` : ""}${autoNext ? " · autoplay on" : ""}`
    : "Last episode of this track";
  const showOuterAmbient = ambientGlow && !liteGlass && !immersed && !miniplayer;
  const isLiveAmbient = liveAmbientActive && nativeActive && showOuterAmbient;

  return (
    <div className="watch-page min-h-screen pb-24 md:pb-8">
      {lightsOff && !immersed && (
        <div
          data-testid="lights-off-scrim"
          className="pointer-events-none fixed inset-0 z-30 bg-black/85"
          aria-hidden="true"
        />
      )}

      {/* ── floating header ───────────────────────────────── */}
      <nav
        data-pip-hide="true"
        className={`liquid-watch-nav sticky items-center gap-2.5 px-3 py-2.5 transition-colors md:px-4 ${
          lightsOff && !immersed ? "z-10" : "z-30"
        } ${
          theater ? "hidden" : "flex"
        } ${lightsOff ? "" : "glass"}`}
      >
        <button
          type="button"
          onClick={() => navigate(-1)}
          aria-label="Go back"
          className="press flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/[0.06] text-white/85 transition hover:bg-white/15 hover:text-white"
        >
          <AiOutlineLeft size={17} />
        </button>

        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold tracking-[-0.015em] text-white">
            {show ? show.name : "Loading…"}
          </p>
          <p className="truncate text-[11.5px] text-white/55">
            <span className="narrow-hide">Episode {ep}</span>
            <span className="narrow-only">Ep {ep}</span>
            {" · "}
            {lang.toUpperCase()}
            {episodeTitle ? ` · ${episodeTitle}` : ""}
          </p>
        </div>

        <div className="relative flex shrink-0 items-center gap-1.5">
          {available !== null && (
            <button
              type="button"
              data-tour="watch-download"
              onClick={() => setDownload(true)}
              onPointerEnter={() => prewarmDownloadPlaylist(nativeActive ? native?.stream?.playlist : null)}
              aria-label="Download episode MP4"
              title="Download episode MP4"
              className="press flex h-10 w-10 items-center justify-center rounded-full bg-white/[0.06] text-white/85 transition hover:bg-white/15 hover:text-white"
            >
              <BsDownload size={15} />
            </button>
          )}
          <button
            ref={menuButtonRef}
            type="button"
            data-tour="watch-options"
            onClick={() => setMenu((open) => !open)}
            aria-label="Playback options"
            aria-haspopup="dialog"
            aria-expanded={menu}
            className="press flex h-10 w-10 items-center justify-center rounded-full bg-white/[0.06] text-white/85 transition hover:bg-white/15 hover:text-white"
          >
            <BsThreeDotsVertical size={16} />
          </button>
        </div>
      </nav>

      <div
        data-pip-watch-container="true"
        className={`mx-auto ${
          theater
            ? "mt-2 max-w-[1920px] px-2 sm:px-4"
            : "mt-3 max-w-[1400px] px-2.5 sm:px-4 md:px-6"
        }`}
      >
        {/* Screen + transport share one column so the controls sit exactly as
            wide as the picture they drive — including on tall desktops where
            the screen is height-capped. */}
        <div className={`relative ${theater ? "" : "watch-stage-col"}`}>
        {/* ── the screen ─────────────────────────────────── */}
        {miniplayer && !immersed && (
          <div
            data-testid="miniplayer-stage-placeholder"
            className="glass watch-miniplayer-placeholder flex aspect-video w-full flex-col items-center justify-center gap-3 rounded-[20px] px-6 text-center md:rounded-[26px]"
          >
            <p className="text-[13.5px] font-semibold text-white">
              Playing in Miniplayer
            </p>
            <p className="max-w-[300px] text-[12px] text-white/55">
              Keep browsing episodes and show details below while playback stays pinned in the corner.
            </p>
            <button
              type="button"
              onClick={() => setMiniplayer(false)}
              className="glass liquid-primary press rounded-full px-4 py-2 text-[12.5px] font-semibold text-white"
            >
              Expand player
            </button>
          </div>
        )}
        <div
          key="watch-player-stage"
          data-testid="watch-player-stage"
          className={`relative ${
            (miniplayer && !immersed) || rotated
              ? ""
              : lightsOff && !immersed
                ? "z-40"
                : "isolate"
          }`}
        >
          {/* Single consolidated outer cinema ambient glow behind the player on desktop */}
          {showOuterAmbient && (
            <div
              data-testid="watch-outer-ambient-glow"
              aria-hidden="true"
              className="pointer-events-none absolute -inset-x-6 -inset-y-4 -z-10 hidden overflow-hidden rounded-[36px] blur-3xl lg:block"
            >
              {show?.thumbnail && (
                <img
                  src={show.thumbnail}
                  alt=""
                  data-testid="watch-outer-ambient-poster"
                  className={`h-full w-full scale-110 object-cover saturate-150 transition-opacity duration-700 ${
                    isLiveAmbient ? "opacity-0" : "opacity-35"
                  }`}
                  decoding="async" />
              )}
              <div
                ref={outerAmbientGlowRef}
                data-testid="watch-outer-ambient-live"
                className="absolute inset-0 opacity-0 transition-opacity duration-700"
              />
            </div>
          )}
        <div
          ref={playerWrapRef}
          data-tour="watch-player"
          data-native-cursor
          data-miniplayer={miniplayer && !immersed ? "true" : undefined}
          className={`watch-player overflow-hidden bg-black ring-1 ring-white/15 ${
            rotated ? "watch-player--landscape" : ""
          } ${
            miniplayer && !immersed
              ? "watch-player--mini fixed bottom-4 right-4 z-50 aspect-video w-[360px] max-w-[calc(100vw-24px)] rounded-[18px] shadow-[0_24px_60px_rgba(0,0,0,0.72)]"
              : theater
                ? "relative aspect-video w-full rounded-[20px] md:rounded-[22px] lg:aspect-auto lg:h-[min(88dvh,calc(100dvh-6.5rem))]"
                : "watch-player--screen relative aspect-video rounded-[20px] md:rounded-[26px]"
          }`}
        >
          {miniplayer && !immersed && (
            <div data-pip-hide="true" className="absolute right-2 top-2 z-[60] flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setMiniplayer(false)}
                aria-label="Expand miniplayer"
                title="Expand player (I)"
                className="glass-strong liquid-player-pill flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-full px-3 text-[11.5px] font-semibold text-[var(--ink)] transition"
              >
                <AiOutlineFullscreen size={13} />
                <span>Expand</span>
              </button>
              <button
                type="button"
                onClick={() => setMiniplayer(false)}
                aria-label="Close miniplayer"
                title="Close miniplayer"
                className="glass-strong liquid-player-pill flex h-11 w-11 items-center justify-center rounded-full text-[var(--ink)] transition"
              >
                <BsX size={17} />
              </button>
            </div>
          )}
          {show && !error && scanning && !nativeActive && !nativePending && (
            <div className="absolute inset-0 overflow-hidden">
              {(show.banner || show.thumbnail) && (
                <img
                  src={show.banner || show.thumbnail || undefined}
                  alt=""
                  aria-hidden="true"
                  className={
                    show.banner
                      ? "h-full w-full scale-[1.03] object-cover opacity-55"
                      : "h-full w-full scale-115 object-cover opacity-35 blur-2xl"
                  }
                  decoding="async" />
              )}
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#050c17]/60 px-6 text-center">
                <span className="h-9 w-9 animate-spin rounded-full border-2 border-white/15 border-t-white/90" />
                <p className="text-[13px] font-medium text-white/85">
                  Finding the fastest server…
                </p>
                <p className="text-[11.5px] text-white/45">
                  Checking sources for this audio track
                </p>
              </div>
            </div>
          )}

          {!show && !error && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#060d1c]">
              <span className="h-9 w-9 animate-spin rounded-full border-2 border-white/15 border-t-[var(--accent)]" />
              <p className="text-[12.5px] text-white/60">Loading episode…</p>
            </div>
          )}

          {error && (
            <div className="absolute inset-0 flex items-center justify-center p-8 text-center">
              <div>
                <p className="text-[14px] text-white/85">Couldn't load this anime.</p>
                <button
                  type="button"
                  onClick={() => {
                    setError(false);
                    setShowRetry((v) => v + 1);
                  }}
                  className="press mt-4 rounded-full glass liquid-primary px-5 py-2 text-[13px] font-semibold text-[var(--ink)] transition hover:bg-white/15"
                >
                  Retry
                </button>
              </div>
            </div>
          )}

          {show && !embedUrl && !scanning && !nativeActive && !nativePending && !strictBlockedEmbed && (
            <div className="absolute inset-0 flex items-center justify-center p-6 text-center">
              <div role="status" className="max-w-[330px]">
                <p className="text-[13.5px] font-semibold text-white/90">
                  {available === null
                    ? "No episodes on this track."
                    : `No source would play Episode ${ep} (${lang.toUpperCase()}).`}
                </p>
                {available !== null && (
                  <p className="mt-1.5 text-[11.5px] leading-snug text-white/55">
                    {failed.length
                      ? `${failed.length} ${failed.length === 1 ? "source was" : "sources were"} tried and gave nothing back — not every source carries every episode.`
                      : "Every source was reached but none of them started playing."}
                  </p>
                )}
                <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                  {available !== null && (
                    <button
                      type="button"
                      className="glass press rounded-full px-4 py-2 text-[12.5px] font-semibold text-white"
                      onClick={handleRescan}
                    >
                      Try the sources again
                    </button>
                  )}
                  {available !== null && hasBothTracks && (
                    <button
                      type="button"
                      className="glass press rounded-full px-4 py-2 text-[12.5px] font-semibold text-white"
                      onClick={() => setEp(ep, lang === "sub" ? "dub" : "sub")}
                    >
                      Try the {lang === "sub" ? "dub" : "subtitles"}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {recoveryNotice && recoveryNotice.epKey === currentResumeKey && (
            <div
              role="status"
              data-testid="direct-recovery-pill"
              className="glass-strong liquid-player-pill pointer-events-auto absolute left-3 top-3 z-[45] flex items-center gap-2 rounded-full px-3 py-1.5 text-[11.5px] font-medium text-white/95"
            >
              <span>{recoveryNotice.message}</span>
              {recoveryNotice.revertLang && (
                <button
                  type="button"
                  onClick={() => {
                    const target = recoveryNotice.revertLang!;
                    setRecoveryNotice(null);
                    handleSwitchLangInPlace(target);
                  }}
                  className="rounded-full bg-white/15 px-2 py-0.5 text-[11px] font-semibold text-white transition hover:bg-white/25"
                >
                  Retry {recoveryNotice.revertLang.toUpperCase()}
                </button>
              )}
              <button
                type="button"
                aria-label="Dismiss status"
                onClick={() => setRecoveryNotice(null)}
                className="flex h-8 w-8 items-center justify-center rounded-full text-white/70 transition hover:bg-white/15 hover:text-white sm:h-7 sm:w-7"
              >
                <BsX size={15} />
              </button>
            </div>
          )}

          {nativeActive && native && (
            <ErrorBoundary
              variant="player"
              name="Video player"
              resetKey={`${id}:${ep}:${lang}:${native.stream.sourceId}`}
            >
            <Suspense fallback={null}>
              <NativePlayer
              key={`native-${id}`}
              playlist={native.stream.playlist}
              tracks={native.stream.tracks}
              thumbnails={native.stream.thumbnails}
              intro={native.stream.intro}
              outro={native.stream.outro}
              malId={ids.malId}
              episodeNumber={streamEp ?? ep}
              animeId={catalogId}
              animeTitle={show?.name ?? ""}
              nextEpisodeNumber={next}
              onNavigatePartyEpisode={(targetAnimeId, targetEp) => {
                if (!targetAnimeId || targetAnimeId === catalogId || targetAnimeId === id) {
                  setEp(targetEp, lang);
                } else {
                  navigate(`/watch/${encodeURIComponent(targetAnimeId)}/${targetEp}?ep=${targetEp}&lang=${lang}`);
                }
              }}
              preferRelay={androidShield}
              lang={native.lang}
              hasBothTracks={hasBothTracks && altEpisodeMatches}
              switchingLang={isSameEpisodeLangSwap ? lang : null}
              onSelectLang={handleSwitchLangInPlace}
              episodeKey={currentResumeKey}
              sourceId={native.stream.sourceId}
              sourceLabel={native.stream.label}
              backupCount={native.stream.backups?.length ?? 0}
              onServerDegraded={(bytesPerSec) => {
                if (!isP1Admitted()) return;
                const switchBudget = sessionSwitchBudgetRef.current;
                if (!switchBudget.canAutoSwitch()) return;
                const activeId = native.stream.sourceId;
                const blockedIds = switchBudget.mergeExcludedIds(failedDirectIds);
                const backups = filterAvailableBackups(
                  native.stream.backups,
                  blockedIds,
                  activeId
                );
                if (!backups.length) return;
                const nowMs = Date.now();
                if (nowMs - lastShadowProbeAtRef.current < 20_000) return;
                lastShadowProbeAtRef.current = nowMs;
                const sessionGen = streamSessionGenRef.current;
                shadowProbeAbortRef.current?.abort();
                const sessionAbort = createAbortController();
                shadowProbeAbortRef.current = sessionAbort;
                const candidateById = new Map(backups.map((b) => [b.sourceId, b]));
                const probeCandidate = async (
                  serverId: string,
                  url: string,
                  isProgressive: boolean,
                  signal?: AbortSignal
                ) => {
                  const t0 = performance.now();
                  const MAX_PROBE_BYTES = 65_536;
                  const headers: Record<string, string> = isProgressive
                    ? { Range: `bytes=0-${MAX_PROBE_BYTES - 1}` }
                    : {};
                  const res = await fetch(url, { method: "GET", mode: "cors", headers, signal });
                  const latencyMs = Math.round(performance.now() - t0);
                  if (!res.ok) {
                    return { serverId, bytesPerSec: 0, latencyMs, ok: false, status: res.status };
                  }
                  let totalBytes = 0;
                  let headText = "";
                  if (res.body && typeof res.body.getReader === "function") {
                    const reader = res.body.getReader();
                    const decoder = !isProgressive ? new TextDecoder("utf-8") : null;
                    try {
                      while (totalBytes < MAX_PROBE_BYTES) {
                        const { done, value } = await reader.read();
                        if (done || !value) break;
                        totalBytes += value.byteLength;
                        if (decoder && headText.length < 512) {
                          headText += decoder.decode(value, { stream: true });
                        }
                        if (totalBytes >= MAX_PROBE_BYTES) break;
                      }
                    } finally {
                      void reader.cancel().catch(() => undefined);
                    }
                  } else if (!isProgressive) {
                    headText = (await res.text()).slice(0, MAX_PROBE_BYTES);
                    totalBytes = headText.length;
                  } else {
                    return { serverId, bytesPerSec: 0, latencyMs, ok: false, inconclusive: true };
                  }
                  if (!isProgressive && !headText.includes("#EXTM3U")) {
                    return { serverId, bytesPerSec: 0, latencyMs, ok: false };
                  }
                  const dtSec = Math.max(0.05, (performance.now() - t0) / 1000);
                  return { serverId, bytesPerSec: totalBytes / dtSec, latencyMs, ok: totalBytes > 0 };
                };
                void sharedServerHealthGovernor
                  .runShadowProbe({
                    activeServerId: activeId,
                    activeBytesPerSec: bytesPerSec,
                    candidateServerIds: backups.map((b) => b.sourceId),
                    probe: async (serverId, signal) => {
                      if (sessionAbort.signal?.aborted || streamSessionGenRef.current !== sessionGen) {
                        return { serverId, bytesPerSec: 0, latencyMs: 0, ok: false, inconclusive: true };
                      }
                      const cand = candidateById.get(serverId);
                      if (!cand) return { serverId, bytesPerSec: 0, latencyMs: 0, ok: false, inconclusive: true };
                      const combinedSignal = signal ?? sessionAbort.signal;
                      const isProgressive = isProgressiveVideoUrl(cand.playlist);
                      const useRelay = shouldPreferPlaybackRelay({
                        androidShield,
                        playlist: cand.playlist,
                      });
                      const primaryUrl = useRelay
                        ? resolveMediaRelayUrl(cand.playlist, { playlist: !isProgressive })
                        : cand.playlist;
                      try {
                        const first = await probeCandidate(serverId, primaryUrl, isProgressive, combinedSignal);
                        if (first.ok || useRelay || combinedSignal?.aborted || sessionAbort.signal?.aborted) return first;
                        // Fallback once through the relay if direct fetch failed with CORS/4xx
                        const relayedUrl = resolveMediaRelayUrl(cand.playlist, { playlist: !isProgressive });
                        return await probeCandidate(serverId, relayedUrl, isProgressive, combinedSignal);
                      } catch {
                        if (!useRelay && !combinedSignal?.aborted && !sessionAbort.signal?.aborted) {
                          try {
                            const relayedUrl = resolveMediaRelayUrl(cand.playlist, { playlist: !isProgressive });
                            return await probeCandidate(serverId, relayedUrl, isProgressive, combinedSignal);
                          } catch {
                            return { serverId, bytesPerSec: 0, latencyMs: 0, ok: false, inconclusive: true };
                          }
                        }
                        return { serverId, bytesPerSec: 0, latencyMs: 0, ok: false, inconclusive: true };
                      }
                    },
                  })
                  .then((decision) => {
                    if (streamSessionGenRef.current !== sessionGen || sessionAbort.signal?.aborted) return;
                    if (!decision.shouldSwitch || !decision.targetServerId) return;
                    // Guard against stale async shadow-probe results overwriting a newer server switch
                    if (nativeRef.current?.stream.sourceId !== activeId) return;
                    const candidate = candidateById.get(decision.targetServerId);
                    if (!candidate) return;
                    if (!switchBudget.recordAutoSwitch(activeId, candidate.sourceId)) return;
                    const resumeSec =
                      livePlaybackRef.current.epKey === currentResumeKey && livePlaybackRef.current.sec > 1
                        ? livePlaybackRef.current.sec
                        : getResumeTime(currentResumeKey);
                    const nextFailedIds = switchBudget.mergeExcludedIds(
                      buildNextFailedDirectIds(failedDirectIds, activeId)
                    );
                    const remaining = filterAvailableBackups(
                      backups,
                      nextFailedIds,
                      candidate.sourceId
                    );
                    const nextMetaKey = JSON.stringify([id, streamEp, lang, mode, nextFailedIds, directRetry]);
                    setDirectFailed({ key: episodeDirectKey, ids: nextFailedIds });
                    activeStreamKeyRef.current = nextMetaKey;
                    setNative({
                      key: nextMetaKey,
                      episodeKey: nativeEpisodeKey,
                      lang,
                      stream: {
                        ...candidate,
                        method: native.stream.method,
                        resolvedMs: decision.probeResult?.latencyMs ?? candidate.latencyMs ?? 0,
                        backups: remaining,
                      },
                      resumeAt: resumeSec > 1 ? resumeSec : 0,
                    });
                    push(`Switched to faster server (${candidate.label})`, "info");
                  })
                  .catch(() => undefined);
              }}
              onRefreshStreamUrl={async () => {
                if (available === null) return false;
                if (refreshingStreamRef.current) return refreshingStreamRef.current;
                const inflight = (async (): Promise<boolean> => {
                  try {
                    invalidateCachedDirectStream(ids, available, lang);
                    const { winner } = await raceDirectStreams({
                      ids,
                      ep: available,
                      lang,
                      preferredId: native.stream.sourceId,
                      excludeIds: failedDirectIds,
                      timeoutMs: 8_000,
                      bypassCache: true,
                      parallelRace,
                    });
                    if (!winner || !winner.playlist || winner.playlist === native.stream.playlist) {
                      return false;
                    }
                    const resumeSec =
                      livePlaybackRef.current.epKey === currentResumeKey && livePlaybackRef.current.sec > 1
                        ? livePlaybackRef.current.sec
                        : native.resumeAt ?? 0;
                    setNative((prev) => {
                      if (!prev || prev.episodeKey !== nativeEpisodeKey) return prev;
                      return {
                        ...prev,
                        stream: {
                          ...winner,
                          method: prev.stream.method,
                        },
                        resumeAt: resumeSec,
                      };
                    });
                    return true;
                  } catch {
                    return false;
                  } finally {
                    refreshingStreamRef.current = null;
                  }
                })();
                refreshingStreamRef.current = inflight;
                return inflight;
              }}
              initialTime={native.resumeAt ?? 0}
              serverMode={mode}
              onSelectServer={handleSelectServer}
              isFullscreen={immersed}
              onToggleFullscreen={() => void toggleFullscreen()}
              isTheater={theater}
              onToggleTheater={() => {
                setMiniplayer(false);
                setTheater((v) => !v);
              }}
              isMiniplayer={miniplayer}
              onToggleMiniplayer={() => {
                setTheater(false);
                setMiniplayer((v) => !v);
              }}
              autoNext={autoNext}
              onToggleAutoNext={() =>
                setAutoNext((v) => {
                  const nextVal = !v;
                  saveAutoNext(nextVal);
                  return nextVal;
                })
              }
              ambientMode={ambientGlow && !liteGlass}
              onToggleAmbientMode={() => setPerformance({ ambientGlow: !ambientGlow })}
              fourZoneAmbilight={fourZoneAmbilight}
              ambientGlowRef={outerAmbientGlowRef}
              onAmbientLiveChange={setLiveAmbientActive}
              initialPartyCode={partyCodeParam}
              onPartyCodeChange={handlePartyCodeChange}
              onControlsVisibilityChange={setNativeControlsVisible}
              hasPrev={prev !== null}
              hasNext={next !== null}
              onPrevEpisode={prev !== null ? () => setEp(prev, lang) : undefined}
              onNextEpisode={
                next !== null
                  ? () => {
                      if (!skipFiller) {
                        setEp(next, lang);
                        return;
                      }
                      void import("@/lib/canonRouter")
                        .then(({ resolveUnifiedCanonNext }) => {
                          const episodes = episodeList.map((n) => {
                            const info = epInfos.get(n);
                            return {
                              id: `${catalogId}:${n}`,
                              number: n,
                              title: info?.title ?? null,
                              isFiller: Boolean(info?.title && /\bfiller\b/i.test(info.title)),
                              isRecap: Boolean(info?.title && /\brecap\b/i.test(info.title)),
                            };
                          });
                          const route = resolveUnifiedCanonNext(episodes, ep, {
                            skipFiller: true,
                            includeMixed: true,
                            includeAnimeCanon: true,
                            includeRecap: false,
                          });
                          if (route.advisory) push(route.advisory);
                          if (route.nextEpisode) {
                            setEp(route.nextEpisode.number, lang);
                          } else if (route.reason !== "all-remaining-filler") {
                            setEp(next, lang);
                          }
                        })
                        .catch(() => setEp(next, lang));
                    }
                  : undefined
              }
              nextEpisodeSpec={resolveGaplessNextEpisodeSpec({
                catalogId,
                nextEp: next,
                lang,
                autoNext,
                skipFiller,
                prefetched: nextPrefetched,
              })}
              onGaplessSwap={
                autoNext && !skipFiller && next !== null
                  ? (swappedEpisodeKey) => {
                      if (nextPrefetched && nextPrefetched.episodeKey === swappedEpisodeKey) {
                        const nextNativeEpisodeKey = JSON.stringify([id, next]);
                        const nextEpisodeDirectKey = `${id}:${next}:${lang}`;
                        const nextNativeMetaKey = JSON.stringify([
                          id,
                          next,
                          lang,
                          mode,
                          [],
                          0,
                        ]);
                        activeStreamKeyRef.current = nextNativeMetaKey;
                        setDirectRetry(0);
                        setDirectFailed({ key: nextEpisodeDirectKey, ids: [] });
                        setNative({
                          key: nextNativeMetaKey,
                          episodeKey: nextNativeEpisodeKey,
                          lang,
                          stream: nextPrefetched.stream,
                          resumeAt: 0,
                        });
                      }
                      setEp(next, lang);
                    }
                  : undefined
              }
              recapSeriesData={recapSeriesData}
              title={show?.name ? `${show.name} · Ep ${ep}` : `Episode ${ep}`}
              subtitleMeta={episodeTitle ?? undefined}
              poster={show?.thumbnail ?? null}
              banner={show?.banner ?? null}
              onPlayback={onNativePlayback}
              onOutroStart={onNativeOutroStart}
              onProgress={(sec, dur) => {
                if (sec > 1) {
                  livePlaybackRef.current = { epKey: currentResumeKey, sec };
                  const now = Date.now();
                  if (now - lastProgressUiUpdateRef.current >= 1500) {
                    lastProgressUiUpdateRef.current = now;
                    if (dur > 0) {
                      const ratio = Math.max(0, Math.min(1, sec / dur));
                      const bucket = Math.floor(ratio * 10) / 10;
                      setWatchProgressRatio((prev) =>
                        Math.abs(prev - bucket) >= 0.09 ? bucket : prev
                      );
                    }
                  }
                  publishLocalPlaybackForHandoff({
                    animeId: catalogId,
                    animeTitle: show?.name ?? `Anime ${catalogId}`,
                    episodeNumber: streamEp ?? ep,
                    currentTime: sec,
                  });
                }
                // Wave 2B Track 2: At >= 75% progress, lazily resolve & OPFS pre-cache next episode segments
                if (prefetchNext && next !== null && dur > 30 && sec / dur >= 0.75) {
                  const nextKey = `${catalogId}:${next}:${lang}`;
                  if (preCacheTriggeredRef.current !== nextKey) {
                    preCacheTriggeredRef.current = nextKey;
                    const net = readNetworkHint();
                    if (net.saveData || (typeof navigator !== "undefined" && navigator.onLine === false)) {
                      return;
                    }
                    void raceDirectStreams({ ids, ep: next, lang, parallelRace })
                      .then((outcome) => {
                        const winner = outcome.winner;
                        const playlistUrl = winner?.playlist;
                        if (!winner || !playlistUrl) return;
                        // Ignore stale prefetch responses if ep/catalogId/lang changed mid-flight
                        if (preCacheTriggeredRef.current !== nextKey) return;
                        setNextPrefetched({
                          episodeKey: nextKey,
                          url: playlistUrl,
                          stream: winner,
                        });
                        const runtimeWin =
                          typeof window !== "undefined"
                            ? (window as unknown as HlsRuntimeWindowLike)
                            : null;
                        if (
                          shouldSkipRemoteRelayPrewarm({
                            url: playlistUrl,
                            preferRelay: androidShield,
                            win: runtimeWin,
                          })
                        ) {
                          return;
                        }
                        return import("@/lib/opfsPreCache").then(({ getSharedOpfsPreCacheManager }) => {
                          const mgr = getSharedOpfsPreCacheManager();
                          return mgr.prefetchEpisode({ episodeKey: nextKey, playlistUrl });
                        });
                      })
                      .catch(() => undefined);
                  }
                }
                // Two-Way AniList/MAL Auto-Scrobble at >= 80% completion (guarded once per watch)
                if (dur > 30 && sec / dur >= 0.8) {
                  void import("@/lib/trackerSync")
                    .then(({ maybeAutoScrobbleEpisode }) =>
                      maybeAutoScrobbleEpisode({
                        animeKey: catalogId,
                        ep: streamEp ?? ep,
                        lang,
                        currentTime: sec,
                        duration: dur,
                        aniListId: show?.aniListId ?? null,
                        malId: show?.malId ?? null,
                        totalEpisodes: show?.episodeCount ?? null,
                      })
                    )
                    .catch(() => undefined);
                }
              }}
              onEnded={() => {
                onNativeEnded();
                void import("@/lib/offlineVault")
                  .then(({ handleEpisodeWatchedForAutoDelete }) =>
                    handleEpisodeWatchedForAutoDelete({
                      showId: catalogId,
                      ep: streamEp ?? ep,
                      lang,
                    })
                  )
                  .catch(() => undefined);
              }}
              onFatal={onNativeFatal}
            />
            </Suspense>
            </ErrorBoundary>
          )}

          {nativePending && (
            <div className="absolute inset-0 overflow-hidden bg-[#050c17]">
              {(show?.banner || show?.thumbnail) && (
                <img
                  src={show?.banner || show?.thumbnail || undefined}
                  alt=""
                  aria-hidden="true"
                  className={
                    show?.banner
                      ? "h-full w-full scale-[1.03] object-cover opacity-60"
                      : "h-full w-full scale-115 object-cover opacity-40 blur-2xl"
                  }
                  decoding="async" />
              )}
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-gradient-to-t from-[#050c17]/90 via-[#050c17]/45 to-[#050c17]/65 px-6 text-center">
                <span className="h-10 w-10 animate-spin rounded-full border-[2.5px] border-white/15 border-t-[var(--accent)]" />
                <p className="text-[13.5px] font-semibold text-white/90">Starting ad-free stream…</p>
                <p className="text-[11.5px] text-white/55">Racing all 10 direct server engines for instant playback</p>
              </div>
            </div>
          )}

          {strictBlockedEmbed && !nativeActive && !nativePending && show && (
            <div className="absolute inset-0 flex items-center justify-center bg-[#050c17]/92 p-3.5 text-center sm:p-6">
              <div role="status" className="max-w-[350px]">
                <span className="mx-auto mb-1.5 flex h-8 w-8 items-center justify-center rounded-full bg-[var(--success)]/15 text-[#a6f2c8] sm:mb-2.5 sm:h-10 sm:w-10">
                  <BsShieldCheck size={16} />
                </span>
                <p className="text-[13px] font-semibold text-white/95 sm:text-[14px]">
                  {unreleasedStatus.unreleased
                    ? unreleasedStatus.theatricalOnly
                      ? "Theatrical / Not Yet Released Digitally"
                      : "Not Yet Aired"
                    : directOnly
                      ? "Third-party embed blocked"
                      : "Direct streams unavailable"}
                </p>
                <p className="mt-1 text-[11px] leading-snug text-white/60 sm:mt-1.5 sm:text-[12px]">
                  {unreleasedStatus.unreleased && unreleasedStatus.reason
                    ? unreleasedStatus.reason
                    : directOnly
                      ? `No direct ad-free HLS stream answered for Episode ${ep} (${lang.toUpperCase()}). Embed pages stay blocked in strict mode.`
                      : `No direct ad-free HLS stream answered for Episode ${ep} (${lang.toUpperCase()}). Third-party embeds are unverified and require your confirmation before loading.`}
                </p>
                <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2 sm:mt-4">
                  <button
                    type="button"
                    onClick={retryDirectStreams}
                    className="glass liquid-primary press rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-white sm:px-4 sm:py-2 sm:text-[12.5px]"
                  >
                    Retry direct
                  </button>
                  {embedUrl && (
                    <button
                      type="button"
                      onClick={() => setAllowEmbedOnceKey(episodeDirectKey)}
                      className="glass press rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-white/80 sm:px-4 sm:py-2 sm:text-[12.5px]"
                    >
                      Allow fallback once
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {embedUrl && !nativeActive && !nativePending && !strictBlockedEmbed && (
            <iframe
              ref={iframeRef}
              key={`${activeId}-${ep}-${lang}`}
              src={embedUrl}
              onLoad={() => {
                loadedUrl.current = attemptKey;
              }}
              title={`${show?.name} - Episode ${ep} (${lang}) [${activeServer?.label}]`}
              allowFullScreen
              allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
              className="h-full w-full border-0"
            />
          )}

          {/* The end of an episode is a decision point, so it is offered as
              one: what plays next, how long until it does, and two ways out. */}
          {upNext != null && (
            <UpNextCard
              episode={upNext}
              durationMs={upNextMs}
              nextEpInfo={epInfos.get(upNext)}
              hideSpoilers={watchProgressRatio < 0.8}
              controlsVisible={nativeActive && nativeControlsVisible}
              onPlayNow={(targetEp) => {
                setUpNext(null);
                setEp(targetEp, lang);
              }}
              onDismiss={dismissUpNext}
            />
          )}

          {/* Nothing floats over the picture while it is playing. Full screen
              is the one exception: there the picture is the whole screen and
              the transport is out of reach, so its way out has to be here
              when the native player isn't providing its own exit control. */}
          {isFullscreen && !nativeActive && (
            <button
              type="button"
              onClick={leaveImmersive}
              className="watch-player__exit"
              aria-label="Exit full screen"
            >
              <AiOutlineFullscreenExit size={15} />
              <span>Exit</span>
            </button>
          )}
        </div>
        </div>

        {/* Rotated mode hides the page behind the picture, so its way out
            sits above it rather than inside the turned box. */}
        {rotated && (
          <button type="button" onClick={leaveImmersive} className="watch-exit" aria-label="Exit landscape">
            <AiOutlineFullscreenExit size={15} />
            <span>Exit</span>
          </button>
        )}

        {/* ── transport ──────────────────────────────────── */}
        {theater && !nativeActive && (
          <button type="button" className="glass press mt-2 rounded-full px-4 py-2 text-sm" onClick={() => setTheater(false)}>
            Exit theater mode
          </button>
        )}
        {transport}

        {/* Inside a frame, silence could mean "no episode" or "slow network",
            and the app used to answer that with an automatic move. Now it says
            so and offers the tap: one known source, one deliberate change. */}
        {(slow || stalled) && !nativeActive && !strictBlockedEmbed && (
          <div role="status" className="glass mt-2 flex flex-wrap items-center gap-2.5 rounded-2xl px-3.5 py-2.5">
            <p className="min-w-0 flex-1 text-[12px] leading-snug text-white/70">
              {stalled
                ? "Automatic source switching is paused for this episode."
                : `${activeServer?.label ?? "This source"} has loaded but nothing is playing yet.`}
            </p>
            <button
              type="button"
              className="glass press rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-white"
              onClick={() => {
                setSlow(false);
                allowNext();
              }}
            >
              Try another source
            </button>
          </div>
        )}
        {show && episodeList.length > 0 && (
          <p className="mt-2 hidden truncate px-1 text-[11.5px] text-white/45 lg:block">
            {episodeHint}
          </p>
        )}

        {/* Phone: jump straight to any nearby episode without opening a sheet. */}
        {show && episodeList.length > 1 && (
          <div className="mt-2.5 lg:hidden">
            <EpisodeStrip
              episodes={episodeList}
              ep={ep}
              watched={watchedSet}
              total={episodeList.length}
              onPick={(n) => setEp(n, lang)}
              onOpenAll={() => setEpSheet(true)}
            />
          </div>
        )}
        </div>

        {theater ? null : (
          <>
            <div
              data-pip-hide="true"
              data-testid="watch-episode-details"
              className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_340px]"
            >
              <div className="min-w-0 space-y-4">
                <Card
                  title={`Episode ${ep}`}
                  meta={show ? `${show.name} · ${lang.toUpperCase()}` : lang.toUpperCase()}
                  badge={
                    <IconBadge tone="ink">
                      <span className="text-[11px] font-bold">EP</span>
                    </IconBadge>
                  }
                  action={
                    /* Below 400px the pill would squeeze the episode title to
                       two letters; the arrow keeps the same destination. */
                    <GhostPill onClick={() => navigate(`/anime/${id}`)} aria-label="Series page">
                      <span className="tight-hide">Series page</span>
                      <BsArrowRight className="tight-only" size={15} />
                    </GhostPill>
                  }
                >
                  {description ? (
                    <p className="line-clamp-4 whitespace-pre-line text-[13.5px] leading-relaxed text-[var(--ink-soft)] sm:line-clamp-none">
                      {description}
                    </p>
                  ) : (
                    <p className="text-[13px] text-[var(--ink-soft)]">
                      No episode synopsis yet — the series page has the full description.
                    </p>
                  )}

                  <div className="mt-4 flex items-center gap-3 border-t border-white/[0.07] pt-3.5">
                    <span className="tnum shrink-0 text-[11.5px] font-semibold text-[var(--ink-soft)]">
                      {watchedSet.size}
                      <span className="font-normal text-[var(--ink-faint)]"> / {episodeList.length}</span>
                    </span>
                    <span className="h-1 flex-1 overflow-hidden rounded-full bg-white/[0.08]">
                      <span
                        className="block h-full w-full origin-left rounded-full bg-[var(--accent)] transition-transform duration-500 will-change-transform"
                        style={{
                          transform: `scaleX(${episodeList.length ? Math.min(1, watchedSet.size / episodeList.length) : 0})`,
                        }}
                      />
                    </span>
                    {watchedSet.has(ep) && (
                      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-[var(--success)]">
                        <BsCheck2 size={11} /> Watched
                      </span>
                    )}
                  </div>
                </Card>

                {/* Wave C: Spoiler-Gated Episode Discussion Pulse + Personal Timestamped Bookmarks */}
                <Suspense fallback={null}>
                  <EpisodeDiscussionPulse
                    animeId={catalogId}
                    animeTitle={show?.name ?? `Anime ${catalogId}`}
                    episodeNumber={streamEp ?? ep}
                    malId={ids.malId}
                    watchProgressRatio={watchProgressRatio}
                    getCurrentTimeSec={() => livePlaybackRef.current.sec}
                  />
                </Suspense>

                {related.length > 0 && (
                  <div className="pt-2">
                    <SectionHeader title="You might also like" />
                    <div className="no-scrollbar flex gap-3 overflow-x-auto pb-1">
                      {related.map(({ relation, show: item }) => (
                        <div key={item._id} className="w-32 shrink-0 sm:w-36 md:w-40">
                          <AnimeCard show={item} tag={relation.replace(/[_-]/g, " ")} lines={1} />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Desktop keeps the full episode rundown beside the page. */}
              <aside className="hidden lg:block">
                <div className="sticky top-24">
                  <Card
                    title="Episodes"
                    meta={`${episodeList.length} available`}
                    badge={
                      <IconBadge tone="ink">
                        <span className="text-[11px] font-bold">EP</span>
                      </IconBadge>
                    }
                    action={
                      <LightSegmented
                        label="Episode layout"
                        segments={[
                          { id: "grid" as const, label: "Grid" },
                          { id: "list" as const, label: "List" },
                        ]}
                        value={epView}
                        onChange={setEpView}
                      />
                    }
                  >
                    <div className="mb-3 flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-[var(--ink-soft)]">
                        Canon Router
                      </span>
                      <button
                        type="button"
                        data-testid="skip-filler-toggle"
                        aria-pressed={skipFiller}
                        onClick={() => {
                          setSkipFiller((v) => {
                            const nextVal = !v;
                            push(nextVal ? "Canon Router: Skip Filler enabled" : "Canon Router: All episodes");
                            return nextVal;
                          });
                        }}
                        className={`press whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold transition ${
                          skipFiller
                            ? "bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-400/40"
                            : "bg-white/[0.08] text-[var(--ink-soft)] hover:bg-white/15 hover:text-white"
                        }`}
                      >
                        {skipFiller ? "Skip Filler: ON" : "Skip Filler"}
                      </button>
                    </div>
                    {episodeList.length === 0 ? (
                      <p className="py-6 text-center text-[13px] text-[var(--ink-soft)]">
                        No episodes on this audio track yet.
                      </p>
                    ) : epView === "grid" ? (
                      <EpisodeGrid
                        episodes={episodeList}
                        ep={ep}
                        watched={watchedSet}
                        onPick={(n) => setEp(n, lang)}
                        className="max-h-[420px] overflow-y-auto"
                        columns="grid-cols-5"
                      />
                    ) : (
                      <EpisodeList
                        episodes={episodeList}
                        ep={ep}
                        watched={watchedSet}
                        onPick={(n) => setEp(n, lang)}
                        epInfos={epInfos}
                        className="max-h-[460px] overflow-y-auto"
                      />
                    )}
                  </Card>

                  <Card title="This session" meta="Playback facts" className="mt-4">
                    <dl className="space-y-2 text-[12.5px]">
                      <SessionRow
                        label="Source"
                        value={nativeActive && native ? native.stream.label : activeServer?.label ?? "Scanning…"}
                      />
                      <SessionRow
                        label="Protection"
                        value={
                          nativeActive
                            ? "Direct HLS · Ad-free"
                            : androidShield
                              ? "Android Ad & Redirect Shield"
                              : strictBlockedEmbed
                                ? "Strict · Embed blocked"
                                : directOnly
                                  ? "Strict Ad-Free Shield"
                                  : "Embed fallback"
                        }
                      />
                      <SessionRow label="Audio" value={lang === "sub" ? "Japanese · subtitles" : "English dub"} />
                      <SessionRow label="Auto-pilot" value={mode === "auto" ? "On" : "Pinned"} />
                      <SessionRow label="Auto-next" value={autoNext ? "On" : "Off"} />
                    </dl>
                  </Card>
                </div>
              </aside>
            </div>

            <Footer compact />
          </>
        )}
      </div>

      {epSheet && (
        <Suspense fallback={null}>
          <EpisodeSheet
            open={epSheet}
            onClose={() => setEpSheet(false)}
            showName={show?.name ?? ""}
            episodes={episodeList}
            ep={ep}
            watched={watchedSet}
            onPick={(n) => setEp(n, lang)}
            view={epView}
            onView={setEpView}
            epInfos={epInfos}
            langLabel={lang.toUpperCase()}
          />
        </Suspense>
      )}

      {download && (
        <Suspense fallback={null}>
          <DownloadSheet
            open={download}
            onClose={closeDownload}
            title={show?.name ?? "Episode"}
            ids={ids}
            ep={available ?? ep}
            lang={lang}
            activeId={activeId}
            activeStream={nativeActive && native ? native.stream : null}
            routePath={`/watch/${id}/${available ?? ep}?ep=${available ?? ep}&lang=${lang}`}
            poster={show?.thumbnail ?? null}
            onChangeEpisode={() => setEpSheet(true)}
          />
        </Suspense>
      )}

      {menu && (
        <Suspense fallback={null}>
          <WatchPlaybackOptionsSheet
            open={menu}
            onClose={() => {
              setMenu(false);
              menuButtonRef.current?.focus({ preventScroll: true });
            }}
            showId={id}
            showName={show?.name}
            hasBothTracks={hasBothTracks}
            lang={lang}
            onChangeLang={(nextLang) => {
              if (!show?.episodes[nextLang].length) return;
              const target = availableEpisode(trackEpisodes(show.episodes[nextLang]), ep);
              if (target !== null) setEp(target, nextLang);
              setMenu(false);
            }}
            available={available}
            watched={watchedSet.has(ep)}
            onMarkWatched={() => {
              recordPlayback();
              setMenu(false);
            }}
            onOpenDownload={() => {
              setMenu(false);
              setDownload(true);
            }}
            universalOwnPlayer={universalOwnPlayer}
            onToggleUniversalOwnPlayer={() => {
              const value = !universalOwnPlayer;
              setStreaming({ universalOwnPlayer: value });
              push(
                value
                  ? "Own player enabled for all servers"
                  : "Host embeds allowed when you pin embed-only servers",
                "info"
              );
            }}
            directOnly={directOnly}
            onToggleDirectOnly={() => {
              const value = !directOnly;
              setDirectOnly(value);
              saveDirectOnlyMode(value);
              if (value) setAllowEmbedOnceKey(null);
              push(
                value
                  ? "Strict ad-free mode on — third-party embeds blocked"
                  : "Strict ad-free mode off — embed fallback enabled",
                "info"
              );
            }}
            autoNext={autoNext}
            onToggleAutoNext={() => {
              const value = !autoNext;
              setAutoNext(value);
              saveAutoNext(value);
              push(value ? "Autoplay next episode on" : "Autoplay next episode off", "info");
            }}
            theater={theater}
            onToggleTheater={() => {
              setMiniplayer(false);
              setTheater((value) => !value);
              setMenu(false);
            }}
            miniplayer={miniplayer}
            onToggleMiniplayer={() => {
              setTheater(false);
              setMiniplayer((value) => !value);
              setMenu(false);
            }}
            lightsOff={lightsOff}
            onToggleLightsOff={() => {
              setLightsOff((value) => !value);
              setMenu(false);
            }}
          />
        </Suspense>
      )}

      {byosOpen && (
        <Suspense fallback={null}>
          <ByosTheaterModal
            open={byosOpen}
            onClose={() => setByosOpen(false)}
            onLaunch={(videoSel, subSel) => {
              if (videoSel.isObjectUrl) {
                byosObjectUrlsRef.current.push(videoSel.url);
              }
              if (subSel?.isObjectUrl) {
                byosObjectUrlsRef.current.push(subSel.url);
              }
              const tracks = subSel
                ? [{ url: subSel.url, label: `BYOS · ${subSel.filename}` }]
                : [];
              setNative({
                key: `byos:${Date.now()}`,
                episodeKey: `byos:${id}:${ep}`,
                lang,
                stream: {
                  sourceId: "byos-theater",
                  label: videoSel.label,
                  method: "page",
                  playlist: videoSel.url,
                  tracks,
                  resolvedMs: 1,
                },
              });
              push(`BYOS Theater active — ${videoSel.label}`, "success");
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

/* ── small local pieces ─────────────────────────────────────── */

const SessionRow: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="flex items-center justify-between gap-3">
    <dt className="text-[var(--ink-soft)]">{label}</dt>
    <dd className="truncate font-semibold text-[var(--ink)]">{value}</dd>
  </div>
);
