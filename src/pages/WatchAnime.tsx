import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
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
  BsCollectionPlay,
  BsDownload,
  BsGear,
  BsLightningChargeFill,
  BsMoonStarsFill,
  BsArrowRight,
  BsPlayBtn,
  BsShieldCheck,
  BsSunFill,
  BsThreeDotsVertical,
  BsX,
} from "react-icons/bs";
import AnimeCard from "@/components/AnimeCard";
import DownloadSheet from "@/components/DownloadSheet";
import Footer from "@/components/Footer";
import SectionHeader from "@/components/SectionHeader";
import ServerPicker from "@/components/ServerPicker";
import { EpisodeGrid, EpisodeList, EpisodeSheet, EpisodeStrip, episodeRanges } from "@/components/EpisodePicker";
import { Card, GhostPill, IconBadge, LightSegmented } from "@/components/ui";
import Sheet from "@/components/Sheet";
import useToasts from "@/lib/toast";
import { UP_NEXT_MS, saveWatchProgress } from "@/server/stream";
import { availableEpisode, availableLanguage, playerSignal, trackEpisodes } from "@/lib/playback";
import NativePlayer, { preloadHlsEngine } from "@/components/NativePlayer";
import { directExtractorFor } from "@/lib/nativeSource";
import {
  directCandidatesFor,
  getDirectOnlyMode,
  invalidateCachedDirectStream,
  prefetchDirectStream,
  promoteHotBackup,
  raceDirectStreams,
  recordDirectFailure,
  saveDirectOnlyMode,
  type DirectStreamResult,
} from "@/lib/directStream";
import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";
import usePlayerSettings, { episodeResumeKey, getResumeTime } from "@/lib/playerSettings";
import { parseTimestampParam } from "@/lib/youtubePlayerLogic";
import { usePlaybackSource } from "@/hooks/usePlaybackSource";
import useUserList from "@/lib/userlist";
import { stripHtml } from "@/utils/text";
import {
  exitFullscreen,
  fullscreenElement,
  lockLandscape,
  prefersLandscape,
  requestFullscreen,
  unlockOrientation,
} from "@/lib/landscape";
import {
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
  const markWatched = useUserList((s) => s.markWatched);
  const watchedMap = useUserList((s) => s.watched);

  const [show, setShow] = useState<ShowDetail | null>(initialShow);
  const [error, setError] = useState(false);
  const [theater, setTheater] = useState(false);
  const [miniplayer, setMiniplayer] = useState(false);
  const [lightsOff, setLightsOff] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  /* No Fullscreen API on iOS Safari or inside some in-app browsers, so the
     player can be turned sideways by rotating the screen itself. */
  const [rotated, setRotated] = useState(false);
  const [touchScreen, setTouchScreen] = useState(false);
  /* An episode's own playlist, resolved by racing ad-free direct HLS endpoints:
     played in our own <video>, so no provider page, no ads, no redirects. */
  const [native, setNative] = useState<{ key: string; stream: DirectStreamResult; resumeAt?: number } | null>(null);
  const [directFailed, setDirectFailed] = useState<{ key: string; ids: string[] }>({ key: "", ids: [] });
  const [directExhaustedKey, setDirectExhaustedKey] = useState<string | null>(null);
  const [directRetry, setDirectRetry] = useState(0);
  /* Strict Ad-Free Mode: never load third-party iframes unless explicitly allowed once. */
  const [directOnly, setDirectOnly] = useState<boolean>(getDirectOnlyMode);
  const [allowEmbedOnceKey, setAllowEmbedOnceKey] = useState<string | null>(null);
  const universalOwnPlayer = usePlayerSettings((s) => s.streaming.universalOwnPlayer);
  const parallelRace = usePlayerSettings((s) => s.streaming.parallelRace);
  const setStreaming = usePlayerSettings((s) => s.setStreaming);
  const defaultLang = usePlayerSettings((s) => s.playback.defaultLang);
  const upNextSeconds = usePlayerSettings((s) => s.playback.upNextSeconds);
  const prefetchNext = usePlayerSettings((s) => s.playback.prefetchNext);
  const ambientGlow = usePlayerSettings((s) => s.performance.ambientGlow);
  const setPerformance = usePlayerSettings((s) => s.setPerformance);
  const liteGlass = usePlayerSettings((s) => s.performance.liteGlass);
  const upNextMs = upNextSeconds * 1000 || UP_NEXT_MS;
  const androidShield = isCapacitorAndroid(
    typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : null
  );
  /* loaded, nothing playing: a hint, not a failure */
  const [slow, setSlow] = useState(false);
  const [related, setRelated] = useState<RelatedShow[]>([]);
  const [autoNext, setAutoNext] = useState<boolean>(getAutoNext());
  const [epView, setEpView] = useState<"grid" | "list">("grid");
  const [epInfos, setEpInfos] = useState<Map<number, EpisodeInfo>>(new Map());
  const [epSheet, setEpSheet] = useState(false);
  const [menu, setMenu] = useState(false);
  const [download, setDownload] = useState(false);
  /* Auto-next used to cut straight to the next episode the instant a player
     reported "ended" — which lands while the last shot is still on screen and
     there is no way back. It now asks first: a short, cancellable countdown. */
  const [upNext, setUpNext] = useState<number | null>(null);
  const playerWrapRef = useRef<HTMLDivElement>(null);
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

  useEffect(() => {
    const onChange = () => {
      const active = fullscreenElement() === playerWrapRef.current;
      setIsFullscreen(active);
      // Leaving full screen by the system's own gesture must hand the phone
      // back upright, or the next app opens sideways.
      if (!active) unlockOrientation();
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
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
  }, []);

  /* One control, three browsers: real full screen where it exists, a
     landscape lock where that is offered, and a rotated screen of our own
     where neither is — rather than a button that silently does nothing. */
  const toggleFullscreen = useCallback(async () => {
    if (immersed) {
      leaveImmersive();
      return;
    }
    const el = playerWrapRef.current;
    if (!el) return;
    if (await requestFullscreen(el)) {
      await lockLandscape();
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
      if (event.key === "Escape") setRotated(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      delete document.body.dataset.view;
    };
  }, [rotated]);

  useEffect(
    () => () => {
      unlockOrientation();
    },
    []
  );

  const epParam = Number(searchParams.get("ep") ?? epRoute ?? "1");
  const requestedEp = Number.isFinite(epParam) ? epParam : 1;
  const urlStartSec = useMemo(() => parseTimestampParam(searchParams.get("t")), [searchParams]);
  const lang = availableLanguage(show?.episodes, searchParams.get("lang") ?? defaultLang);
  useEffect(() => {
    // Eagerly warm hls.js in parallel with show & stream discovery.
    void preloadHlsEngine();
    let alive = true;
    getShow(id)
      .then((s) => {
        if (!alive) return;
        setShow(s);
        getRelatedShows(id).then((r) => alive && setRelated(r)).catch(() => undefined);
      })
      .catch(() => alive && setError(true));
    return () => {
      alive = false;
    };
  }, [id]);

  const episodeList = useMemo(() => trackEpisodes(show?.episodes[lang] ?? []), [show, lang]);
  const available = availableEpisode(episodeList, requestedEp);
  const ep = available ?? requestedEp;
  const catalogId = show?.canonicalCatalogId ?? show?._id ?? id;
  const currentResumeKey = episodeResumeKey(catalogId, ep);
  const watchedSet = useMemo(() => {
    const merged = new Set<number>();
    for (const num of watchedMap[`${catalogId}:sub`] ?? []) merged.add(num);
    for (const num of watchedMap[`${catalogId}:dub`] ?? []) merged.add(num);
    return merged;
  }, [watchedMap, catalogId]);
  // Canonicalize an unavailable deep link without adding a spurious Back entry.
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
      setSearchParams({ ep: String(num), lang: nextLang });
      window.scrollTo({ top: 0, behavior: "smooth" });
    },
    [setSearchParams]
  );

  /* ?download=1 is how the series page hands off: the sheet belongs to the
     episode being watched, so the link lands here rather than on a poster. */
  const wantsDownload = searchParams.get("download") === "1";
  useEffect(() => {
    if (wantsDownload) setDownload(true);
  }, [wantsDownload]);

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
  const failedDirectIds = useMemo(
    () => (directFailed.key === episodeDirectKey ? directFailed.ids : []),
    [directFailed, episodeDirectKey]
  );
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
  const directExhausted =
    directExhaustedKey === episodeDirectKey ||
    (wantsDirect && remainingDirectCandidates.length === 0);
  const nativeMetaKey = JSON.stringify([id, streamEp, lang, mode, failedDirectIds, directRetry]);
  const nativeActive = Boolean(native && native.key === nativeMetaKey);
  const nativePending = Boolean(wantsDirect && !directExhausted && !nativeActive);
  const strictBlockedEmbed = Boolean(
    directOnly &&
      directExhausted &&
      allowEmbedOnceKey !== episodeDirectKey
  );

  const NATIVE_RACE_DEADLINE = androidShield ? 16_000 : 14_000;
  const activeStreamKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!wantsDirect || directExhausted || streamEp === null) {
      activeStreamKeyRef.current = null;
      setNative(null);
      return;
    }
    // If a direct stream is already playing for this exact episode/server/retry,
    // keep it running seamlessly when extra metadata (e.g. malId) hydrates in!
    if (activeStreamKeyRef.current === nativeMetaKey) return;

    let alive = true;
    const controller = new AbortController();
    setNative(null);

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
          console.debug("[playback] direct race exhausted", { key: episodeDirectKey });
          setDirectExhaustedKey(episodeDirectKey);
          return;
        }
        loadedUrl.current = attemptKeyRef.current;
        activeStreamKeyRef.current = nativeMetaKey;
        const epKey = episodeResumeKey(catalogId, streamEp);
        let startSec = 0;
        if (urlStartSec && urlStartSec > 0 && consumedTimestampRef.current !== epKey) {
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
          stream: winner,
          resumeAt: startSec,
        });
      })
      .catch(() => {
        if (!alive) return;
        setDirectExhaustedKey(episodeDirectKey);
      });

    return () => {
      alive = false;
      controller.abort();
    };
  }, [
    wantsDirect,
    directExhausted,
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

  const recordPlayback = useCallback(() => {
    if (!show || available === null) return;
    // Key by (catalogId, episode) rather than lang so switching server or SUB <-> DUB
    // never duplicates history or disturbs Continue Watching.
    const key = `${catalogId}:${available}`;
    if (recorded.current === key) return;
    recorded.current = key;
    saveWatchProgress({ id: catalogId, malId: show.malId, title: show.name, poster: show.thumbnail, ep: available, lang });
    if (!watchedSet.has(available)) {
      markWatched(catalogId, lang, available);
    }
  }, [show, available, catalogId, lang, markWatched, watchedSet]);

  const onNativePlayback = useCallback(() => {
    playedUrl.current = attemptKeyRef.current;
    setSlow(false);
    recordPlayback();
    // Quietly prefetch the next episode's direct stream so switching episodes is instant.
    if (prefetchNext && next !== null) prefetchDirectStream(ids, next, lang);
  }, [recordPlayback, prefetchNext, next, ids, lang]);

  const onNativeEnded = useCallback(() => {
    const key = JSON.stringify([catalogId, lang, available]);
    recordPlayback();
    endedPlayback.current = key;
    if (autoNext && next !== null) setUpNext(next);
  }, [autoNext, next, recordPlayback, catalogId, lang, available]);

  /**
   * Direct CDN failed fatally: first try <100ms instant hot-standby failover at
   * the exact playback timestamp before ever triggering a full network re-race!
   */
  const onNativeFatal = useCallback(
    (resumeAtSec?: number) => {
      const currentStream = native?.stream;
      const failedId = currentStream?.sourceId;
      if (failedId) {
        recordDirectFailure(failedId);
      }

      if (resumeAtSec && resumeAtSec > 1) {
        livePlaybackRef.current = { epKey: currentResumeKey, sec: resumeAtSec };
      }

      if (currentStream) {
        const promoted = promoteHotBackup(currentStream, failedDirectIds);
        if (promoted) {
          setNative({
            key: nativeMetaKey,
            stream: promoted,
            resumeAt: resumeAtSec && resumeAtSec > 1 ? resumeAtSec : 0,
          });
          push(`Switched seamlessly to ${promoted.label}`, "info");
          return;
        }
      }

      if (available !== null) invalidateCachedDirectStream(ids, available, lang);
      if (failedId) {
        setDirectFailed((prev) => {
          const list = prev.key === episodeDirectKey ? prev.ids : [];
          return list.includes(failedId)
            ? prev
            : { key: episodeDirectKey, ids: [...list, failedId] };
        });
      } else {
        setDirectExhaustedKey(episodeDirectKey);
      }
    },
    [native, failedDirectIds, nativeMetaKey, available, ids, lang, episodeDirectKey, currentResumeKey, push]
  );

  const retryDirectStreams = useCallback(() => {
    if (available !== null) invalidateCachedDirectStream(ids, available, lang);
    setDirectFailed({ key: episodeDirectKey, ids: [] });
    setDirectExhaustedKey(null);
    setAllowEmbedOnceKey(null);
    setDirectRetry((v) => v + 1);
  }, [available, ids, lang, episodeDirectKey]);

  useEffect(() => {
    if (!embedUrl) return;
    const origin = new URL(embedUrl).origin;
    const frame = iframeRef.current;
    const onMessage = (event: MessageEvent) => {
      if (!frame || frame !== iframeRef.current || event.source !== frame.contentWindow || event.origin !== origin) return;
      const signal = playerSignal(event.data);
      if (!signal) return;
      if (signal === "error") { fail(); return; }
      liveFrame.current = frame;
      if (signal === "played") playedUrl.current = attemptKey;
      const key = JSON.stringify([catalogId, lang, available]);
      if (signal === "played" && endedPlayback.current === key) {
        recorded.current = null;
        endedPlayback.current = null;
      }
      if (signal === "played" || signal === "ended") recordPlayback();
      if (signal === "ended") endedPlayback.current = key;
      if (signal === "ended" && autoNext && next !== null) setUpNext(next);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [embedUrl, attemptKey, autoNext, next, fail, recordPlayback, catalogId, lang, available]);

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
    if (!embedUrl || !activeServer?.signals || nativeActive || nativePending || strictBlockedEmbed) return;
    const timer = window.setTimeout(() => {
      if (playedUrl.current === attemptKey) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      setSlow(true);
    }, playDeadline);
    return () => window.clearTimeout(timer);
  }, [attemptKey, embedUrl, activeServer, playDeadline, nativeActive, nativePending, strictBlockedEmbed]);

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

  /* The countdown behind the "Up next" card. Cleared by dismissal, by the
     timer itself, and by any episode change, so a stale card can never fire. */
  useEffect(() => {
    if (upNext == null) return;
    if (upNext === ep) {
      setUpNext(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setUpNext(null);
      setEp(upNext, lang);
    }, upNextMs);
    return () => window.clearTimeout(timer);
  }, [upNext, ep, lang, setEp, upNextMs]);

  useEffect(() => {
    setUpNext(null);
  }, [ep, lang]);

  /* Escape unwinds the most recent thing first: the up-next offer, then miniplayer,
     then the two immersive modes. Closing a sheet is handled by the dialog itself. */
  useEffect(() => {
    if (!theater && !miniplayer && !lightsOff && upNext == null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.fullscreenElement) return;
      if (document.querySelector("dialog[open]")) return;
      if (upNext != null) setUpNext(null);
      else if (miniplayer) setMiniplayer(false);
      else if (theater) setTheater(false);
      else setLightsOff(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [theater, miniplayer, lightsOff, upNext]);

  /** Synopsis as plain text — cached responses may still hold raw HTML. */
  const description = useMemo(() => stripHtml(show?.description), [show]);
  const episodeTitle = epInfos.get(ep)?.title ?? null;
  const hasBothTracks = Boolean(show && show.episodes.sub.length && show.episodes.dub.length);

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
          onSelect={selectMode}
          results={results ?? []}
          failed={failed}
          probing={probing}
          rescan={rescan}
        />
      )}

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

  return (
    <div className="watch-page min-h-screen pb-24 md:pb-8">
      {lightsOff && !immersed && (
        <div className="pointer-events-none fixed inset-0 z-20 bg-black/85" aria-hidden="true" />
      )}

      {/* ── floating header ───────────────────────────────── */}
      <nav
        className={`liquid-watch-nav sticky top-[calc(0.75rem+env(safe-area-inset-top,0px))] z-30 items-center gap-2.5 px-3 py-2.5 transition-all md:px-4 ${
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
        className={`mx-auto max-w-[1400px] px-2.5 sm:px-4 md:px-6 ${
          lightsOff ? "relative z-30" : ""
        } ${theater ? "mt-2" : "mt-3"}`}
      >
        {/* Screen + transport share one column so the controls sit exactly as
            wide as the picture they drive — including on tall desktops where
            the screen is height-capped. */}
        <div className={`relative ${theater ? "" : "watch-stage-col"}`}>
        {/* Subtle cinema ambient glow behind the player on desktop */}
        {ambientGlow && !liteGlass && !immersed && show?.thumbnail && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -inset-x-6 -top-4 bottom-12 -z-10 hidden overflow-hidden rounded-[36px] opacity-35 blur-3xl lg:block"
          >
            <img
              src={show.thumbnail}
              alt=""
              className="h-full w-full scale-110 object-cover saturate-150"
            />
          </div>
        )}
        {/* ── the screen ─────────────────────────────────── */}
        {miniplayer && !immersed && (
          <div
            data-testid="miniplayer-stage-placeholder"
            className="glass flex aspect-video w-full flex-col items-center justify-center gap-3 rounded-[20px] px-6 text-center md:rounded-[26px]"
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
          ref={playerWrapRef}
          data-tour="watch-player"
          data-native-cursor
          data-miniplayer={miniplayer && !immersed ? "true" : undefined}
          className={`watch-player overflow-hidden bg-black ring-1 ring-white/15 ${
            rotated ? "watch-player--landscape" : ""
          } ${
            miniplayer && !immersed
              ? "fixed bottom-4 right-4 z-50 aspect-video w-[min(360px,calc(100vw-24px))] rounded-[18px] shadow-[0_24px_60px_rgba(0,0,0,0.72)]"
              : theater
                ? "relative h-[min(88dvh,calc(100dvh-6.5rem))] rounded-[22px]"
                : "watch-player--screen relative aspect-video rounded-[20px] md:rounded-[26px]"
          }`}
        >
          {miniplayer && !immersed && (
            <div className="absolute right-2 top-2 z-[60] flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setMiniplayer(false)}
                aria-label="Expand miniplayer"
                title="Expand player (I)"
                className="flex h-7 items-center gap-1 rounded-full bg-black/75 px-2.5 text-[11px] font-semibold text-white backdrop-blur-md transition hover:bg-black/90"
              >
                <AiOutlineFullscreen size={12} />
                <span>Expand</span>
              </button>
              <button
                type="button"
                onClick={() => setMiniplayer(false)}
                aria-label="Close miniplayer"
                title="Close miniplayer"
                className="flex h-7 w-7 items-center justify-center rounded-full bg-black/75 text-white backdrop-blur-md transition hover:bg-black/90"
              >
                <BsX size={15} />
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
                />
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
                  onClick={() => window.location.reload()}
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
                      onClick={rescan}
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

          {nativeActive && native && (
            <NativePlayer
              key={`native-${nativeMetaKey}-${native.stream.sourceId}`}
              playlist={native.stream.playlist}
              tracks={native.stream.tracks}
              intro={native.stream.intro}
              outro={native.stream.outro}
              preferRelay={androidShield || native.stream.method === "api"}
              lang={lang}
              episodeKey={currentResumeKey}
              sourceId={native.stream.sourceId}
              sourceLabel={native.stream.label}
              backupCount={native.stream.backups?.length ?? 0}
              initialTime={native.resumeAt ?? 0}
              serverMode={mode}
              onSelectServer={(nextServer) => {
                setDirectFailed({ key: episodeDirectKey, ids: [] });
                setDirectExhaustedKey(null);
                selectMode(nextServer);
              }}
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
              ambientMode={ambientGlow}
              onToggleAmbientMode={() => setPerformance({ ambientGlow: !ambientGlow })}
              hasPrev={prev !== null}
              hasNext={next !== null}
              onPrevEpisode={prev !== null ? () => setEp(prev, lang) : undefined}
              onNextEpisode={next !== null ? () => setEp(next, lang) : undefined}
              title={show?.name ? `${show.name} · Ep ${ep}` : `Episode ${ep}`}
              subtitleMeta={episodeTitle ?? undefined}
              poster={show?.thumbnail ?? null}
              banner={show?.banner ?? null}
              onPlayback={onNativePlayback}
              onProgress={(sec) => {
                if (sec > 1) {
                  livePlaybackRef.current = { epKey: currentResumeKey, sec };
                }
              }}
              onEnded={onNativeEnded}
              onFatal={onNativeFatal}
            />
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
                />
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
                  Third-party embed blocked
                </p>
                <p className="mt-1 text-[11px] leading-snug text-white/60 sm:mt-1.5 sm:text-[12px]">
                  No direct ad-free HLS stream answered for Episode {ep} ({lang.toUpperCase()}). Embed pages stay blocked in strict mode.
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
            <div className="watch-upnext glass-strong liquid-light">
              <span className="watch-upnext__bar" style={{ animationDuration: `${upNextMs}ms` }} aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="text-[9.5px] font-semibold uppercase tracking-[0.14em] text-[var(--ink-faint)]">
                  Up next
                </p>
                {/* The announcement is the label only — the buttons below must
                    stay outside the live region or screen readers will read
                    "Play now" as part of the announcement. */}
                <p
                  role="status"
                  aria-live="polite"
                  className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--ink)]"
                >
                  Episode {upNext}
                  {epInfos.get(upNext)?.title ? ` · ${epInfos.get(upNext)!.title}` : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setUpNext(null);
                  setEp(upNext, lang);
                }}
                className="glass liquid-primary press watch-upnext__play"
              >
                <BsPlayBtn size={11} />
                Play now
              </button>
              <button
                type="button"
                onClick={() => setUpNext(null)}
                aria-label="Stay on this episode"
                className="watch-upnext__dismiss"
              >
                <BsX size={15} />
              </button>
            </div>
          )}

          {/* Nothing floats over the picture while it is playing. Full screen
              is the one exception: there the picture is the whole screen and
              the transport is out of reach, so its way out has to be here. */}
          {isFullscreen && (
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

        {/* Rotated mode hides the page behind the picture, so its way out
            sits above it rather than inside the turned box. */}
        {rotated && (
          <button type="button" onClick={leaveImmersive} className="watch-exit" aria-label="Exit landscape">
            <AiOutlineFullscreenExit size={15} />
            <span>Exit</span>
          </button>
        )}

        {/* ── transport ──────────────────────────────────── */}
        {theater && <button type="button" className="glass press mt-2 rounded-full px-4 py-2 text-sm" onClick={() => setTheater(false)}>Exit theater mode</button>}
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
            <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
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
                        className="block h-full rounded-full bg-[var(--accent)] transition-[width] duration-500"
                        style={{
                          width: `${episodeList.length ? Math.round((watchedSet.size / episodeList.length) * 100) : 0}%`,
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

      <DownloadSheet
        open={download}
        onClose={closeDownload}
        title={show?.name ?? "Episode"}
        ids={ids}
        ep={available ?? ep}
        lang={lang}
        activeId={activeId}
        activeStream={nativeActive && native ? native.stream : null}
        onChangeEpisode={() => setEpSheet(true)}
      />

      <Sheet
        open={menu}
        onClose={() => {
          setMenu(false);
          menuButtonRef.current?.focus({ preventScroll: true });
        }}
        eyebrow={show?.name}
        title="Playback options"
        icon={
          <span className="icon-badge bg-white/10 text-white">
            <BsPlayBtn size={14} />
          </span>
        }
      >
        {hasBothTracks && (
          <div className="mb-2 px-1">
            <p className="px-2.5 pb-2 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-[var(--ink-faint)]">
              Audio
            </p>
            <LightSegmented
              label="Audio"
              className="w-full"
              segments={[
                { id: "sub" as const, label: "Sub — Japanese" },
                { id: "dub" as const, label: "Dub — English" },
              ]}
              value={lang}
              onChange={(nextLang) => {
                if (!show?.episodes[nextLang].length) return;
                const target = availableEpisode(trackEpisodes(show.episodes[nextLang]), ep);
                if (target !== null) setEp(target, nextLang);
                setMenu(false);
              }}
            />
          </div>
        )}

        <div className="space-y-1">
          {available !== null && <MenuRow
            icon={<BsCheck2 size={13} />}
            label={watchedSet.has(ep) ? "Episode marked watched" : "Mark episode watched"}
            hint="For players that don't report playback"
            onClick={() => { recordPlayback(); setMenu(false); }}
            control={null}
          />}
          {available !== null && (
            <MenuRow
              icon={<BsDownload size={13} />}
              label="Download episode"
              hint="Sources for this episode, with direct files where the host allows"
              onClick={() => {
                setMenu(false);
                setDownload(true);
              }}
              control={<BsChevronRight size={11} className="text-[var(--ink-faint)]" />}
            />
          )}
          <MenuRow
            icon={<BsPlayBtn size={13} />}
            label="Own player for all servers"
            hint="Use Zenkai's Liquid Glass player for every server"
            onClick={() => {
              const value = !universalOwnPlayer;
              setStreaming({ universalOwnPlayer: value });
              push(
                value
                  ? "Own player enabled for all servers"
                  : "Host embeds allowed when you pin embed-only servers",
                "info"
              );
            }}
            control={
              <span className="liquid-switch scale-[0.76]" aria-hidden="true">
                <span className="liquid-switch__thumb" />
              </span>
            }
            pressed={universalOwnPlayer}
            role="switch"
          />
          <MenuRow
            icon={<BsShieldCheck size={13} />}
            label="Strict ad-free mode"
            hint="Only play direct HLS streams — block third-party embed pages"
            onClick={() => {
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
            control={
              <span className="liquid-switch scale-[0.76]" aria-hidden="true">
                <span className="liquid-switch__thumb" />
              </span>
            }
            pressed={directOnly}
            role="switch"
          />
          <MenuRow
            icon={<BsLightningChargeFill size={13} />}
            label="Auto-next"
            hint="Next episode when this ends"
            onClick={() => {
              const value = !autoNext;
              setAutoNext(value);
              saveAutoNext(value);
              push(value ? "Autoplay next episode on" : "Autoplay next episode off", "info");
            }}
            control={
              <span className="liquid-switch scale-[0.76]" aria-hidden="true">
                <span className="liquid-switch__thumb" />
              </span>
            }
            pressed={autoNext}
            role="switch"
          />
          <MenuRow
            icon={<PlayModeGlyph on={theater} />}
            label="Theater mode"
            hint="Fill the screen, hide the page (T)"
            onClick={() => {
              setMiniplayer(false);
              setTheater((value) => !value);
              setMenu(false);
            }}
            control={<span className="tnum text-[11px] font-semibold text-[var(--ink-faint)]">{theater ? "On" : "Off"}</span>}
          />
          <MenuRow
            icon={<BsPlayBtn size={13} />}
            label="Miniplayer"
            hint="Float video in corner while browsing episodes (I)"
            onClick={() => {
              setTheater(false);
              setMiniplayer((value) => !value);
              setMenu(false);
            }}
            control={<span className="tnum text-[11px] font-semibold text-[var(--ink-faint)]">{miniplayer ? "On" : "Off"}</span>}
          />
          <MenuRow
            icon={lightsOff ? <BsSunFill size={13} /> : <BsMoonStarsFill size={13} />}
            label={lightsOff ? "Lights on" : "Dim the lights"}
            hint="Darken everything but the video"
            onClick={() => {
              setLightsOff((value) => !value);
              setMenu(false);
            }}
            control={<span className="tnum text-[11px] font-semibold text-[var(--ink-faint)]">{lightsOff ? "On" : "Off"}</span>}
          />
        </div>

        <Link
          to="/settings"
          onClick={() => setMenu(false)}
          className="mt-2 flex items-center gap-2.5 rounded-[14px] border-t border-white/[0.09] px-3.5 py-3 text-[13px] font-medium text-[var(--ink)] transition hover:bg-white/[0.05]"
        >
          <BsGear size={14} className="text-[var(--accent)]" />
          Player & subtitle settings
          <BsChevronRight size={11} className="ml-auto text-[var(--ink-faint)]" />
        </Link>

        <Link
          to={`/anime/${id}`}
          className="flex items-center gap-2.5 rounded-[14px] px-3.5 py-2.5 text-[13px] font-medium text-[var(--ink)] transition hover:bg-white/[0.05]"
        >
          <BsCollectionPlay size={14} className="text-[var(--ink-soft)]" />
          Series page
          <BsChevronRight size={11} className="ml-auto text-[var(--ink-faint)]" />
        </Link>
      </Sheet>
    </div>
  );
}

/* ── small local pieces ─────────────────────────────────────── */

const MenuRow: React.FC<{
  icon: React.ReactNode;
  label: string;
  hint?: string;
  control: React.ReactNode;
  onClick: () => void;
  pressed?: boolean;
  role?: "switch" | "button";
}> = ({ icon, label, hint, control, onClick, pressed, role = "button" }) => (
  <button
    type="button"
    role={role}
    aria-checked={role === "switch" ? pressed : undefined}
    aria-pressed={role === "button" ? pressed : undefined}
    onClick={onClick}
    className="flex w-full items-center gap-2.5 rounded-[14px] px-3 py-2.5 text-left transition hover:bg-white/[0.05]"
  >
    <span className="text-[var(--ink-soft)]">{icon}</span>
    <span className="min-w-0 flex-1">
      <span className="block text-[13px] font-medium text-[var(--ink)]">{label}</span>
      {hint && <span className="block truncate text-[10.5px] text-[var(--ink-faint)]">{hint}</span>}
    </span>
    {control}
  </button>
);

const PlayModeGlyph: React.FC<{ on: boolean }> = ({ on }) =>
  on ? <AiOutlineFullscreenExit size={14} /> : <AiOutlineFullscreen size={14} />;

const SessionRow: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="flex items-center justify-between gap-3">
    <dt className="text-[var(--ink-soft)]">{label}</dt>
    <dd className="truncate font-semibold text-[var(--ink)]">{value}</dd>
  </div>
);
