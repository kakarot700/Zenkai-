// ─────────────────────────────────────────────────────────────
//  Otaku Own Player — Cinema-Grade Liquid Glass HLS Video Player
//
//  Zero third-party iframes, zero ad scripts, zero popups, zero clutter.
//  - Edge-to-edge cinema scrims (no heavy box blocking the picture)
//  - Smart persistent controls: never vanishes while hovered, focused, or using menus
//  - Bulletproof playback: extensionless HLS support, startup & stall watchdogs,
//    automatic relay failover, muted autoplay fallback with 1-tap unmute
//  - Broadcast-grade safe-text WebVTT subtitles with italic narration support,
//    vector stroke outlines, container-responsive sizing, and local .vtt/.srt upload
//  - Built-in in-player Server Switcher, +85s Anime OP Skip, Hold-to-2× speed,
//    cumulative double-tap seek, Prev/Next episode buttons, and mobile Screen Lock
// ─────────────────────────────────────────────────────────────

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type RefObject } from "react";
import type HlsType from "hls.js";
import {
  createAbortController,
  safeHasPointerCapture,
  safeReleasePointerCapture,
  safeSetPointerCapture,
} from "@/lib/browserCompat";
import {
  exitFullscreen,
  fullscreenElement,
  requestFullscreen,
} from "@/lib/landscape";
import {
  BsArrowCounterclockwise,
  BsArrowClockwise,
  BsBadgeCc,
  BsBadgeCcFill,
  BsFastForwardFill,
  BsFullscreen,
  BsFullscreenExit,
  BsHddStack,
  BsAspectRatio,
  BsLockFill,
  BsPauseFill,
  BsPip,
  BsPlayFill,
  BsSkipEndFill,
  BsSkipForwardFill,
  BsSkipStartFill,
  BsSliders,
  BsSoundwave,
  BsUnlockFill,
  BsVolumeMuteFill,
  BsVolumeUpFill,
  BsWindowStack,
} from "react-icons/bs";
import { apiUrl, isCrossOriginApi, resolveMediaRelayUrl } from "@/lib/apiOrigin";
import type { OpfsPreCacheManager } from "@/lib/opfsPreCache";
import { hostNeedsRelay, markHostNeedsRelay } from "@/lib/directStream";
import {
  extractMasterVariants,
  getCachedMasterManifest,
  seedActivePlayerManifest,
  setCachedMasterManifest,
  setCachedPlaylistDuration,
  variantsToPlayerLevels,
} from "@/lib/hlsManifestCache";
import {
  isRotatedLandscapeElement,
  visualHorizontalRatio,
  visualPointerDelta,
  visualRectHeight,
} from "@/lib/landscape";
import {
  classifyHlsNetworkError,
  createAbrStepDownController,
  createRecoveryLoopGuard,
  extractRetryAfterHeader,
  isTimeBuffered,
  kickHlsSeekLoad,
  parseRetryAfterMs,
  resolveInitialStartPosition,
  resolveSafeDurationUpdate,
  shouldAcceptClockTimeUpdate,
  shouldTriggerSeekRecoveryReload,
  type AbrStepDownController,
  type NativeFatalInfo,
  type RecoveryLoopGuard,
} from "@/lib/hlsRecovery";
import {
  isProgressiveVideoUrl,
  mergeSkipMarkers,
  skipMarkersFromProviderSpans,
  type SkipMarker,
  type SkipMarkerType,
  type SkipSpan,
} from "@/lib/nativeSource";
import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";
import {
  REMOTE_RELAY_HLS_BUFFER_CAPS,
  buildHlsConfig,
  isLowMemoryDevice,
  isMobileViewport,
  isRemoteWebRelay,
  resolveAutoLevelCapping,
  resolveLongFormHlsTuning,
  resolvePreferredQualityLevel,
  shouldSkipRemoteRelayPrewarm,
  writePersistedEwmaBandwidth,
  type HlsRuntimeWindowLike,
} from "@/lib/hlsConfig";
import {
  clearAmbientGlowElement,
  shouldRunAmbientSampler,
  shouldRunFlashGuardSampler,
  shouldRunSubVisionSampler,
  startAmbientSampler,
} from "@/lib/ambientSampler";
import {
  createPlayerVideoBackdrop,
  type PlayerBackdropController,
} from "@/lib/playerVideoBackdrop";
import { createPlaybackClockStore, resolveActiveBufferedEnd } from "@/lib/playbackClockStore";
import {
  isAssContent,
  isAssTrackUrl,
  parseVttCues,
  pickSubtitleTrack,
  type VttCue,
} from "@/lib/subtitles";
import {
  resolveFrameOrSpeedShortcut,
  resolveFrameStepSeconds,
  updateEstimatedFrameDuration,
} from "@/lib/playerControlsHelpers";
import type { AssRendererHandle } from "@/lib/assRenderer";
import usePerAnimePrefs, { resolveEffectiveAnimePrefs } from "@/lib/perAnimePrefs";
import usePlayerSettings, {
  clampSubtitleOffset,
  getResumeTime,
  saveResumeTime,
} from "@/lib/playerSettings";
import { formatClock } from "@/lib/clip";
import {
  YOUTUBE_SPEED_STEPS,
  buildPlayerChapters,
  buildTimestampedWatchUrl,
  clampPlaybackSpeed,
  createDesktopClickCoordinator,
  createTouchSeekCoalescer,
  type DesktopClickCoordinator,
  type TouchSeekCoalescer,
} from "@/lib/youtubePlayerLogic";
import { classifySourceQuality, qualityBadgeClasses } from "@/lib/sourceQuality";
import type {
  AudioFingerprintCollector,
  AutoSkipUndoState,
  SeriesFingerprintStore,
} from "@/lib/audioFingerprintSkip";

const AUTO_SKIP_UNDO_DURATION_MS = 5_000;
import type {
  AbLoopState,
  ActiveMenu,
  CinemaColorProfile,
  HlsTelemetrySnapshot,
  QualityLevelOption,
  SleepTimerOption,
  VideoFitMode,
} from "@/components/player/types";
import PlayerTimeline from "@/components/player/PlayerTimeline";
import {
  PlayerChapterPill,
  PlayerClockReadout,
} from "@/components/player/PlayerClock";
import PlayerSubtitleOverlay, { type ImmersionOverlayToken } from "@/components/player/PlayerSubtitleOverlay";
import PlayerSleepBadge from "@/components/player/PlayerSleepBadge";
import PlayerSwipeHud, { createSwipeHudStore } from "@/components/player/PlayerSwipeHud";
import { useMediaSession } from "@/hooks/useMediaSession";
import { usePictureInPicture } from "@/hooks/usePictureInPicture";
import { preloadHlsEngine } from "@/lib/hlsPreload";
import { createStallWatchdog } from "@/lib/stallWatchdog";
import { isPlayableMediaUrl } from "@/lib/playback";
import { audioPipelineManager } from "@/lib/audioPipelineManager";
import {
  ByteProgressWatchdog,
  resolveSlowServerHlsOverrides,
} from "@/lib/serverHealthGovernor";
import {
  computeProactiveRefreshDelayMs,
  HttpRecoveryFSM,
} from "@/lib/httpRecoveryFsm";
import {
  capturePlaybackSwapSnapshot,
  normalizeHlsAudioTracks,
  normalizeNativeAudioTracks,
  resolveHotSwapRestore,
  type AudioTrackOption,
  type NativeAudioTrackListLike,
  type PlaybackSwapSnapshot,
} from "@/lib/playerHotSwap";
import type { ThumbnailCue } from "@/lib/thumbnails";
import { createSubtitleVisionStore } from "@/lib/adaptiveSubtitleVision";
import {
  ANIME4K_PRESET_CONFIGS,
  DEFAULT_ANIME4K_PRESET,
  DEFAULT_HYPERRES_LOUPE,
  HYPERRES_INTENT_PRESETS,
  clampLoupeConfig,
  clampSplitPosition,
  formatHyperResTelemetryHud,
  migrateLegacyPreset,
  resolveLayeredHyperResPreset,
  type Anime4KBackend,
  type Anime4KPreset,
  type HyperResIntentPreset,
  type HyperResLoupeConfig,
} from "@/lib/anime4kPresets";
import { getSharedZenkaiGpuHub } from "@/lib/zenkaiGpuHub";
import type { SmartSpeedConfig } from "@/lib/immersionStudio";
import type { SpoilerSafeSeriesData } from "@/lib/spoilerSafeRecap";
import type { AudioMasteringChain } from "@/lib/audioMastering";
import type { AudioMasteringPrefs } from "@/lib/playerSettings";
import type { HypeSignalKind } from "@/lib/hypeHeatmap";
import type {
  WatchPartyChatMessage,
  WatchPartyControlMode,
  WatchPartyParticipant,
  WatchPartyPoll,
  WatchPartyQueueItem,
  WatchPartyReactionEvent,
  WatchPartyRole,
  WatchPartySession,
  WatchPartyStatus,
} from "@/lib/watchParty";
import {
  isAndroidPipActive,
  subscribeAndroidPipActions,
  subscribeAndroidPipMode,
  syncAndroidPipState,
} from "@/lib/androidPipBridge";
import {
  notifyAndroidPlaybackTimestamp,
  notifyAndroidVideoPlaybackActive,
} from "@/lib/androidNativeBridge";
import {
  clearP0PlaybackState,
  isP1Admitted,
  reportP0PlaybackBuffer,
} from "@/lib/networkPriority";
import { subscribePlayerSeek } from "@/lib/bookmarks";
import type { RemotePlaybackCapability } from "@/lib/remotePlayback";

// Lazy-loaded OPFS pre-cache singleton — keeps opfsPreCache.ts (21 kB) off NativePlayer's critical path
let cachedOpfsManager: OpfsPreCacheManager | null = null;
let opfsManagerLoader: Promise<OpfsPreCacheManager | null> | null = null;
function warmOpfsPreCacheManager(): Promise<OpfsPreCacheManager | null> {
  if (cachedOpfsManager) return Promise.resolve(cachedOpfsManager);
  if (!opfsManagerLoader) {
    opfsManagerLoader = import("@/lib/opfsPreCache")
      .then((m) => {
        cachedOpfsManager = m.getSharedOpfsPreCacheManager();
        return cachedOpfsManager;
      })
      .catch(() => null);
  }
  return opfsManagerLoader;
}

// Tiny pure Watch Party helpers so watchParty.ts is never statically imported into NativePlayer
const canPartyControlPlayback = (role: WatchPartyRole, mode: WatchPartyControlMode): boolean =>
  role === "host" || mode === "democratic";
const enqueuePartyQueue = (
  queue: readonly WatchPartyQueueItem[],
  item: WatchPartyQueueItem
): WatchPartyQueueItem[] => [...queue.filter((q) => q.id !== item.id), item];
const removePartyQueue = (
  queue: readonly WatchPartyQueueItem[],
  id: string
): WatchPartyQueueItem[] => queue.filter((q) => q.id !== id);
const popNextPartyQueue = (
  queue: readonly WatchPartyQueueItem[]
): { next: WatchPartyQueueItem | null; rest: WatchPartyQueueItem[] } =>
  queue.length > 0 ? { next: queue[0], rest: queue.slice(1) } : { next: null, rest: [] };

const PlayerMenus = lazy(() => import("@/components/player/PlayerMenus"));
const PlayerStatsOverlay = lazy(() => import("@/components/player/PlayerStatsOverlay"));
const PlayerShortcutsModal = lazy(() => import("@/components/player/PlayerShortcutsModal"));
const PlayerContextMenu = lazy(() => import("@/components/player/PlayerContextMenu"));
const WatchPartyDrawer = lazy(() => import("@/components/player/WatchPartyDrawer"));
const Anime4KCanvasBridge = lazy(() => import("@/components/player/Anime4KCanvasBridge"));
const ImmersionStudioDrawer = lazy(() => import("@/components/ImmersionStudioDrawer"));
const SpoilerSafeRecapSheet = lazy(() => import("@/components/player/SpoilerSafeRecapSheet"));
const TranslateFrameLensModal = lazy(() => import("@/components/player/TranslateFrameLensModal"));
const QuoteCardMakerModal = lazy(() => import("@/components/player/QuoteCardMakerModal"));
const CompanionRemoteDrawer = lazy(() => import("@/components/CompanionRemoteDrawer"));

interface VideoFrameMetadataLike {
  mediaTime: number;
  presentedFrames?: number;
}

type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    callback: (now: DOMHighResTimeStamp, metadata: VideoFrameMetadataLike) => void
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

export interface NativePlayerProps {
  playlist: string;
  tracks: { url: string; label: string }[];
  thumbnails?: string | null;
  title: string;
  subtitleMeta?: string;
  lang?: "sub" | "dub";
  hasBothTracks?: boolean;
  switchingLang?: "sub" | "dub" | null;
  onSelectLang?: (nextLang: "sub" | "dub") => void;
  episodeKey?: string;
  sourceId?: string;
  sourceLabel?: string;
  /** Number of verified hot-standby backup engines ready for instant failover */
  backupCount?: number;
  /** Optional timestamp (seconds) to seek immediately upon hot-standby failover */
  initialTime?: number;
  serverMode?: string;
  onSelectServer?: (serverId: string) => void;
  poster?: string | null;
  banner?: string | null;
  intro?: SkipSpan | null;
  outro?: SkipSpan | null;
  skipMarkers?: readonly SkipMarker[];
  malId?: number | null;
  episodeNumber?: number | null;
  animeId?: string;
  animeTitle?: string;
  nextEpisodeNumber?: number | null;
  onNavigatePartyEpisode?: (animeId: string, episodeNumber: number) => void;
  /** Route through `/api/media` on request #1 for hotlink-gated CDNs */
  preferRelay?: boolean;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  isTheater?: boolean;
  onToggleTheater?: () => void;
  isMiniplayer?: boolean;
  onToggleMiniplayer?: () => void;
  autoNext?: boolean;
  onToggleAutoNext?: () => void;
  ambientMode?: boolean;
  onToggleAmbientMode?: () => void;
  fourZoneAmbilight?: boolean;
  ambientGlowRef?: RefObject<HTMLDivElement | null>;
  onAmbientLiveChange?: (active: boolean) => void;
  initialPartyCode?: string | null;
  onPartyCodeChange?: (code: string | null) => void;
  onControlsVisibilityChange?: (visible: boolean) => void;
  hasPrev?: boolean;
  hasNext?: boolean;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  onPlayback: () => void;
  onProgress?: (seconds: number, duration: number) => void;
  onOutroStart?: () => void;
  onEnded: () => void;
  /** Optional prefetched next episode stream for dual-<video> gapless binge pre-warm/swap. */
  nextEpisodeSpec?: { episodeKey: string; url: string } | null;
  /** Called when gapless binge completes an instant slot swap to the next episode. */
  onGaplessSwap?: (episodeKey: string) => void;
  /** Optional spoiler-safe series recap & cast metadata capped at `episodeNumber`. */
  recapSeriesData?: SpoilerSafeSeriesData | null;
  /** Optional callback when ByteProgressWatchdog detects slow-but-alive degraded throughput. */
  onServerDegraded?: (bytesPerSec: number) => void;
  /** Optional callback requesting proactive signed-URL refresh at 80% TTL. */
  onRefreshStreamUrl?: () => void | Promise<boolean | void>;
  /** The playlist could not be played even after relay + recovery retries */
  onFatal: (resumeAtSec?: number, info?: NativeFatalInfo) => void;
}

const SPEED_STEPS = YOUTUBE_SPEED_STEPS;
const DESKTOP_IDLE_MS = 6_000;
const TOUCH_IDLE_MS = 8_500;
const LEAVE_HIDE_MS = 1_600;
const MAX_LOCAL_SUB_BYTES = 2 * 1024 * 1024;

const relayedPlaylist = (url: string): string => resolveMediaRelayUrl(url, { playlist: true });
const relayedAsset = (url: string): string => resolveMediaRelayUrl(url, { playlist: false });

// eslint-disable-next-line react-refresh/only-export-components
export function resolveNativeVideoSource(url: string, relayed: boolean): string {
  if (!relayed) return url;
  return isProgressiveVideoUrl(url) ? relayedAsset(url) : relayedPlaylist(url);
}
const isSafeHttps = isPlayableMediaUrl;
const isCoarsePointer = (): boolean =>
  typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;

// eslint-disable-next-line react-refresh/only-export-components
export function buildVideoFilter(
  brightness: number,
  colorProfile: CinemaColorProfile,
  flashAttenuation = 0
): string | undefined {
  const parts: string[] = [];
  const safeAtten = Math.max(0, Math.min(1, Number.isFinite(flashAttenuation) ? flashAttenuation : 0));
  const effectiveBrightness = brightness * (1 - 0.38 * safeAtten);
  if (Math.abs(effectiveBrightness - 1) > 0.005) {
    parts.push(`brightness(${effectiveBrightness.toFixed(2)})`);
  }
  if (safeAtten > 0.01) {
    parts.push(`contrast(${(1 - 0.25 * safeAtten).toFixed(2)})`);
  }
  if (colorProfile === "vivid") parts.push("saturate(1.24) contrast(1.07)");
  else if (colorProfile === "cinema") parts.push("contrast(1.09) saturate(1.06) sepia(0.08)");
  else if (colorProfile === "night") parts.push("brightness(0.88) sepia(0.16) contrast(0.96)");
  return parts.length ? parts.join(" ") : undefined;
}

// eslint-disable-next-line react-refresh/only-export-components
export function resolveBackdropPosterClass(liteGlass: boolean): string {
  return liteGlass
    ? "h-full w-full object-cover brightness-[0.52] saturate-125"
    : "h-full w-full scale-115 object-cover blur-2xl brightness-[0.52] saturate-125";
}

// eslint-disable-next-line react-refresh/only-export-components
export function canAttachWebAudio(
  video: Pick<HTMLVideoElement, "currentSrc" | "src" | "crossOrigin">,
  pageOrigin: string = typeof window !== "undefined" ? window.location.origin : ""
): boolean {
  const src = (video.currentSrc || video.src || "").trim();
  if (!src) return false;
  if (/^blob:/i.test(src)) return true;
  if (video.crossOrigin?.toLowerCase() === "anonymous") return true;
  if (!pageOrigin) return false;
  try {
    return new URL(src, pageOrigin).origin === pageOrigin;
  } catch {
    return false;
  }
}

function skipMarkerId(marker: SkipMarker): string {
  return `${marker.type}:${Math.round(marker.start)}:${Math.round(marker.end)}`;
}

function skipPromptMeta(type: SkipMarkerType): { label: string; badgeText: string } {
  switch (type) {
    case "op":
    case "mixed-op":
      return { label: "Skip opening", badgeText: "Opening skipped" };
    case "ed":
    case "mixed-ed":
      return { label: "Skip ending", badgeText: "Ending skipped" };
    case "recap":
      return { label: "Skip recap", badgeText: "Recap skipped" };
  }
}

export default function NativePlayer({
  playlist,
  tracks,
  thumbnails,
  title,
  subtitleMeta,
  lang = "sub",
  hasBothTracks = false,
  switchingLang = null,
  onSelectLang,
  episodeKey = "",
  sourceId,
  sourceLabel,
  backupCount = 0,
  initialTime = 0,
  serverMode = "auto",
  onSelectServer,
  poster,
  banner,
  intro,
  outro,
  skipMarkers: propSkipMarkers,
  malId,
  episodeNumber,
  animeId = "",
  animeTitle = "",
  nextEpisodeNumber = null,
  onNavigatePartyEpisode,
  preferRelay = false,
  isFullscreen = false,
  onToggleFullscreen,
  isTheater = false,
  onToggleTheater,
  isMiniplayer = false,
  onToggleMiniplayer,
  autoNext,
  onToggleAutoNext,
  ambientMode = true,
  onToggleAmbientMode,
  fourZoneAmbilight = false,
  ambientGlowRef,
  onAmbientLiveChange,
  initialPartyCode = null,
  onPartyCodeChange,
  onControlsVisibilityChange,
  hasPrev = false,
  hasNext = false,
  onPrevEpisode,
  onNextEpisode,
  onPlayback,
  onProgress,
  onOutroStart,
  onEnded,
  nextEpisodeSpec = null,
  onGaplessSwap,
  recapSeriesData = null,
  onServerDegraded,
  onRefreshStreamUrl,
  onFatal,
}: NativePlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [activeSlot, setActiveSlot] = useState<import("@/lib/gaplessBinge").GaplessSlotId>("A");
  const activeSlotRef = useRef<import("@/lib/gaplessBinge").GaplessSlotId>("A");
  const slotAVideoRef = useRef<HTMLVideoElement | null>(null);
  const slotBVideoRef = useRef<HTMLVideoElement | null>(null);
  const mountedVideoElementsRef = useRef<Set<HTMLVideoElement>>(new Set());
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const setSlotARef = useCallback((el: HTMLVideoElement | null) => {
    slotAVideoRef.current = el;
    if (el) mountedVideoElementsRef.current.add(el);
    if (activeSlotRef.current === "A") {
      videoRef.current = el;
    }
  }, []);
  const setSlotBRef = useCallback((el: HTMLVideoElement | null) => {
    slotBVideoRef.current = el;
    if (el) mountedVideoElementsRef.current.add(el);
    if (activeSlotRef.current === "B") {
      videoRef.current = el;
    } else if (!el && gaplessControllerRef.current) {
      gaplessControllerRef.current.dispose();
      gaplessControllerRef.current = null;
      gaplessPrewarmedKeyRef.current = null;
    }
  }, []);
  const backdropCanvasRef = useRef<HTMLCanvasElement>(null);
  const backdropControllerRef = useRef<PlayerBackdropController | null>(null);
  const gaplessControllerRef = useRef<import("@/lib/gaplessBinge").GaplessBingeController | null>(null);
  const gaplessPrewarmedKeyRef = useRef<string | null>(null);
  const standbyHlsMapRef = useRef<
    Map<
      HTMLVideoElement,
      {
        hls: HlsType;
        url: string;
        episodeKey: string;
        throughRelay: boolean;
        cleanupPrewarmListeners: () => void;
      }
    >
  >(new Map());
  const gaplessPromotedRef = useRef<{
    specEpisodeKey: string;
    url: string;
    previousUrl: string;
    slot: import("@/lib/gaplessBinge").GaplessSlotId;
    hls: HlsType | null;
    throughRelay: boolean;
    cleanupPrewarmListeners?: () => void;
  } | null>(null);
  const governorMaxHeightRef = useRef<number | null>(null);
  const deviceGovernorRef = useRef<import("@/lib/deviceGovernor").DeviceGovernorController | null>(null);
  const [anime4kSplit, setAnime4kSplit] = useState<number>(0);
  const [anime4kLoupe, setAnime4kLoupe] = useState<HyperResLoupeConfig>(() => ({
    ...DEFAULT_HYPERRES_LOUPE,
  }));
  const [anime4kStatus, setAnime4kStatus] = useState<{
    backend: Anime4KBackend;
    tainted: boolean;
    contextLost: boolean;
    effectivePreset?: Anime4KPreset;
    thermalThrottled?: boolean;
    cssFilter?: string | null;
    gpuPresenting?: boolean;
    srcHeight?: number;
    outHeight?: number;
    lastFrameTimeMs?: number | null;
    drsBypassed?: boolean;
    drsScaled?: boolean;
    scaleRegime?: import("@/lib/anime4kPresets").HyperResScaleRegime;
    pacingMode?: string;
  }>({ backend: "noop", tainted: false, contextLost: false, gpuPresenting: false });
  const anime4kCaptureFrameRef = useRef<(() => HTMLCanvasElement | null) | null>(null);
  const handleCaptureFrameReady = useCallback((fn: (() => HTMLCanvasElement | null) | null) => {
    anime4kCaptureFrameRef.current = fn;
  }, []);
  const subtitleVisionStore = useMemo(() => createSubtitleVisionStore(), []);
  const [immersionOpen, setImmersionOpen] = useState(false);
  const [immersionTokenizer, setImmersionTokenizer] = useState<
    ((text: string) => readonly ImmersionOverlayToken[]) | undefined
  >(undefined);
  const [stageImmersionToken, setStageImmersionToken] = useState<{
    surface: string;
    reading?: string;
    cueText?: string;
    requestId: number;
  } | null>(null);
  const [smartSpeedConfig, setSmartSpeedConfig] = useState<SmartSpeedConfig | undefined>(undefined);
  const smartSpeedAppliedRef = useRef(false);
  const fpCollectorRef = useRef<AudioFingerprintCollector | null>(null);
  const fpStoreRef = useRef<SeriesFingerprintStore | null>(null);
  const fpSeriesKeyRef = useRef<string>("");
  const [recapOpen, setRecapOpen] = useState(false);
  const [signLensOpen, setSignLensOpen] = useState(false);
  const [quoteCardOpen, setQuoteCardOpen] = useState(false);
  const [companionRemoteOpen, setCompanionRemoteOpen] = useState(false);
  const [audioOnlyMode, setAudioOnlyMode] = useState(false);
  const [autoTranslateLang, setAutoTranslateLang] = useState<string | null>(null);
  const [autoTranslateNotice, setAutoTranslateNotice] = useState<string | null>(null);
  const [translatingSubs, setTranslatingSubs] = useState(false);
  const originalCuesRef = useRef<VttCue[]>([]);
  const [remotePlaybackCap, setRemotePlaybackCap] = useState<RemotePlaybackCapability>({
    supported: false,
    kind: "none",
    label: "Cast / AirPlay",
  });
  const [remoteDeviceAvailable, setRemoteDeviceAvailable] = useState(true);
  const externalPlayerSupported = useMemo(
    () => (typeof window !== "undefined" ? isCapacitorAndroid(window as unknown as RuntimeWindowLike) : false),
    []
  );
  const nativeAndroidPlayerSupported = useMemo(() => {
    if (!externalPlayerSupported || typeof window === "undefined") return false;
    const cap = (window as unknown as { Capacitor?: { Plugins?: { ZenkaiNativePlayer?: { play?: unknown } } } })
      .Capacitor;
    return typeof cap?.Plugins?.ZenkaiNativePlayer?.play === "function";
  }, [externalPlayerSupported]);
  const hlsRef = useRef<HlsType | null>(null);
  const byteWatchdogRef = useRef<ByteProgressWatchdog | null>(null);
  const activeStartPositionRef = useRef<number | null>(null);
  const lastSeekKickRef = useRef<{ time: number; at: number } | null>(null);
  const recoveryLoopGuardRef = useRef<RecoveryLoopGuard>(createRecoveryLoopGuard());
  const abrStepDownRef = useRef<AbrStepDownController>(createAbrStepDownController());
  const hlsPrevEpisodeKeyRef = useRef<string>(episodeKey);
  const longFormAppliedRef = useRef<boolean>(false);
  const hlsTelemetryRef = useRef<HlsTelemetrySnapshot>({
    throughRelay: false,
    lastFragLoadMs: null,
    lastFragTtfbMs: null,
    isProgressive: false,
  });
  const subInputRef = useRef<HTMLInputElement>(null);
  const ambientTaintedRef = useRef(false);
  const ambientLiveNotifiedRef = useRef(false);
  const [clockStore] = useState(() => createPlaybackClockStore());
  const [swipeHudStore] = useState(() => createSwipeHudStore());
  const [containerWidth, setContainerWidth] = useState(0);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioSourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const compressorNodeRef = useRef<DynamicsCompressorNode | null>(null);
  const masteringChainRef = useRef<AudioMasteringChain | null>(null);
  const isMountedRef = useRef(true);

  const hideTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const seekFeedbackTimerRef = useRef<number | null>(null);
  const tapTimerRef = useRef<number | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const lockHintTimerRef = useRef<number | null>(null);
  const holdActiveRef = useRef(false);
  const spaceKeyDownRef = useRef(false);
  const preHoldSpeedRef = useRef(1);
  const suppressNextClickRef = useRef(false);
  const swipeStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    side: "left" | "right" | null;
    startVal: number;
    currentVal?: number;
    active: boolean;
    captured: boolean;
    target: HTMLDivElement | null;
  } | null>(null);
  const volumeDragActiveRef = useRef(false);
  const volumeInputRef = useRef<HTMLInputElement>(null);
  const lastPointerTypeRef = useRef<string>("mouse");
  const desktopClickTimerRef = useRef<number | null>(null);
  const desktopClickCoordRef = useRef<DesktopClickCoordinator | null>(null);
  const desktopClickHandlersRef = useRef<{
    onFullscreen: () => void;
    onReveal: () => void;
    onFlashBezel: (kind: "play" | "pause") => void;
    onSyncParty: (timeSec: number, playing: boolean) => void;
  }>({
    onFullscreen: () => {},
    onReveal: () => {},
    onFlashBezel: () => {},
    onSyncParty: () => {},
  });
  const touchSeekCoalescerRef = useRef<TouchSeekCoalescer | null>(null);
  const autoSkipUndoTimerRef = useRef<number | null>(null);
  const [autoSkipUndo, setAutoSkipUndo] = useState<AutoSkipUndoState | null>(null);
  const [camDspDismissed, setCamDspDismissed] = useState(false);

  const sourceQuality = useMemo(
    () => classifySourceQuality({ url: playlist, title, label: sourceLabel }),
    [playlist, title, sourceLabel]
  );

  const findCompositorCanvases = useCallback(() => {
    const container = containerRef.current;
    if (!container) return { anime4kCanvas: null, assCanvas: null };
    const a4k = container.querySelector<HTMLCanvasElement>('canvas[data-testid="anime4k-canvas"]');
    const anime4kCanvas =
      a4k && a4k.width > 0 && a4k.height > 0 && !a4k.classList.contains("opacity-0") ? a4k : null;
    const ass =
      container.querySelector<HTMLCanvasElement>(".JASSUB canvas, canvas.jassub-canvas") ?? null;
    const assCanvas = ass && ass.width > 0 && ass.height > 0 ? ass : null;
    return { anime4kCanvas, assCanvas };
  }, []);

  const hoveringControlsRef = useRef(false);
  const focusedControlsRef = useRef(false);
  const lastTapRef = useRef<{ at: number; side: "left" | "center" | "right"; accum: number }>({
    at: 0,
    side: "center",
    accum: 0,
  });
  const autoSkippedRef = useRef<Set<string>>(new Set());
  const outroNotifiedRef = useRef(false);
  const resumedRef = useRef(false);
  const onFatalRef = useRef(onFatal);
  onFatalRef.current = onFatal;
  const onServerDegradedRef = useRef(onServerDegraded);
  onServerDegradedRef.current = onServerDegraded;
  const onRefreshStreamUrlRef = useRef(onRefreshStreamUrl);
  onRefreshStreamUrlRef.current = onRefreshStreamUrl;
  const fatalFiredRef = useRef(false);
  const clearWatchdogsRef = useRef<(() => void) | null>(null);
  const clearStallTimersRef = useRef<(() => void) | null>(null);
  const emitFatal = useCallback((resumeAtSec?: number, info?: NativeFatalInfo) => {
    if (fatalFiredRef.current) return;
    fatalFiredRef.current = true;
    clearWatchdogsRef.current?.();
    clearStallTimersRef.current?.();
    onFatalRef.current(resumeAtSec, info);
  }, []);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const initialTimeRef = useRef(initialTime);
  initialTimeRef.current = initialTime;
  const onOutroStartRef = useRef(onOutroStart);
  onOutroStartRef.current = onOutroStart;
  const hasPlayedFrameRef = useRef(false);
  const hasLoadedSourceRef = useRef(false);
  const hotSwapSnapshotRef = useRef<PlaybackSwapSnapshot | null>(null);

  const subtitlesPrefs = usePlayerSettings((s) => s.subtitles);
  const performancePrefs = usePlayerSettings((s) => s.performance);
  const playbackPrefs = usePlayerSettings((s) => s.playback);
  const globalAudioPrefs = usePlayerSettings((s) => s.audio);
  const perAnimePrefsMap = usePerAnimePrefs((s) => s.prefs);
  const setAnimePref = usePerAnimePrefs((s) => s.setAnimePref);
  const effectiveAnimePrefs = useMemo(
    () =>
      resolveEffectiveAnimePrefs(animeId, perAnimePrefsMap, {
        playback: playbackPrefs,
        subtitles: subtitlesPrefs,
        audio: globalAudioPrefs,
      }),
    [animeId, perAnimePrefsMap, playbackPrefs, subtitlesPrefs, globalAudioPrefs]
  );
  const audioPrefs = effectiveAnimePrefs.audio;
  const audioPrefsRef = useRef(audioPrefs);
  audioPrefsRef.current = audioPrefs;
  const liteGlassPref = usePlayerSettings((s) => s.performance.liteGlass);
  const playbackPrefsRef = useRef(playbackPrefs);
  playbackPrefsRef.current = playbackPrefs;
  const effectiveSpeedRef = useRef(effectiveAnimePrefs.speed);
  effectiveSpeedRef.current = effectiveAnimePrefs.speed;
  const setSubtitlesPrefs = usePlayerSettings((s) => s.setSubtitles);
  const setPlaybackPrefs = usePlayerSettings((s) => s.setPlayback);
  const setPerformancePrefs = usePlayerSettings((s) => s.setPerformance);
  const setAudioPrefs = usePlayerSettings((s) => s.setAudio);
  const applySubtitlePreset = usePlayerSettings((s) => s.applySubtitlePreset);

  // Phase 4: 3-layer HyperRes-2× persistence (Per-Anime override > Global > Off default)
  const resolvedHyperRes = useMemo(
    () =>
      resolveLayeredHyperResPreset({
        animeId: animeId || null,
        perAnimeOverrides: performancePrefs.hyperResPerAnime,
        globalPreset: performancePrefs.hyperResPreset,
      }),
    [animeId, performancePrefs.hyperResPerAnime, performancePrefs.hyperResPreset]
  );
  const anime4kPreset: HyperResIntentPreset = resolvedHyperRes.preset;
  const hasPerAnimeHyperResOverride = Boolean(
    animeId && performancePrefs.hyperResPerAnime?.[animeId]
  );

  const setAnime4kPreset = useCallback(
    (next: Anime4KPreset) => {
      const normalized = migrateLegacyPreset(next);
      if (animeId && performancePrefs.hyperResPerAnime?.[animeId]) {
        setPerformancePrefs({
          hyperResPerAnime: {
            ...performancePrefs.hyperResPerAnime,
            [animeId]: normalized,
          },
        });
      } else {
        setPerformancePrefs({ hyperResPreset: normalized });
      }
    },
    [animeId, performancePrefs.hyperResPerAnime, setPerformancePrefs]
  );

  const handleToggleHyperResPerAnimeOverride = useCallback(() => {
    if (!animeId) return;
    const nextMap = { ...(performancePrefs.hyperResPerAnime ?? {}) };
    if (nextMap[animeId]) {
      delete nextMap[animeId];
      setPerformancePrefs({ hyperResPerAnime: nextMap });
    } else {
      nextMap[animeId] = anime4kPreset;
      setPerformancePrefs({ hyperResPerAnime: nextMap });
    }
  }, [animeId, anime4kPreset, performancePrefs.hyperResPerAnime, setPerformancePrefs]);

  const handleToggleHyperResLoupe = useCallback(() => {
    setAnime4kLoupe((prev) => clampLoupeConfig({ ...prev, enabled: !prev.enabled }));
  }, []);

  const handleCycleHyperResPreset = useCallback(() => {
    const idx = HYPERRES_INTENT_PRESETS.indexOf(anime4kPreset);
    const next = HYPERRES_INTENT_PRESETS[(idx + 1) % HYPERRES_INTENT_PRESETS.length];
    setAnime4kPreset(next);
    return next;
  }, [anime4kPreset, setAnime4kPreset]);
  const assRendererRef = useRef<AssRendererHandle | null>(null);
  const [sessionSubOffset, setSessionSubOffset] = useState<number>(effectiveAnimePrefs.subtitleOffset);
  const sessionSubOffsetRef = useRef(sessionSubOffset);
  sessionSubOffsetRef.current = sessionSubOffset;

  const [playing, setPlaying] = useState(false);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);
  const [backdropMounted, setBackdropMounted] = useState(true);
  const [buffering, setBuffering] = useState(true);
  const [longBuffering, setLongBuffering] = useState(false);
  const [duration, setDuration] = useState(0);
  const durationRef = useRef(0);
  durationRef.current = duration;
  const [aniSkipMarkers, setAniSkipMarkers] = useState<SkipMarker[]>([]);
  const [aniSkipSettled, setAniSkipSettled] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [mutedByPolicy, setMutedByPolicy] = useState(false);
  const [speed, setSpeed] = useState<number>(effectiveAnimePrefs.speed);
  const speedRef = useRef<number>(speed);
  speedRef.current = speed;
  const [holdBoost, setHoldBoost] = useState(false);
  const [levels, setLevels] = useState<QualityLevelOption[]>(() => {
    const cached = getCachedMasterManifest(playlist);
    return cached?.variants?.length ? variantsToPlayerLevels(cached.variants) : [];
  });
  const pendingQualityHeightRef = useRef<number | null>(null);
  const [selectedLevel, setSelectedLevel] = useState<number>(-1);
  const selectedLevelRef = useRef<number>(selectedLevel);
  selectedLevelRef.current = selectedLevel;
  const bufferingRef = useRef<boolean>(buffering);
  bufferingRef.current = buffering;
  const prevAudioOnlyModeRef = useRef<boolean>(audioOnlyMode);
  const hasUserGestureRef = useRef<boolean>(false);
  const [hasUserGesture, setHasUserGesture] = useState<boolean>(false);
  const [activeHeight, setActiveHeight] = useState<number | null>(null);
  const [audioTracks, setAudioTracks] = useState<AudioTrackOption[]>([]);
  const [activeAudioTrack, setActiveAudioTrack] = useState<number>(-1);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isAndroidPip, setIsAndroidPip] = useState<boolean>(() => isAndroidPipActive());
  const isAndroidPipRef = useRef(isAndroidPip);
  isAndroidPipRef.current = isAndroidPip;
  const [pinControls, setPinControls] = useState(false);
  const [locked, setLocked] = useState(false);
  const [lockHint, setLockHint] = useState(false);
  const [menu, setMenu] = useState<ActiveMenu>(null);
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const prevMenuForPacingRef = useRef<ActiveMenu>(null);
  const [seekBadge, setSeekBadge] = useState<{ text: string; side: "left" | "right" | "center" } | null>(null);
  const [skipPrompt, setSkipPrompt] = useState<{
    id: string;
    label: string;
    badgeText: string;
    from: number;
    to: number;
    type: SkipMarkerType;
  } | null>(null);
  const [customSubTrack, setCustomSubTrack] = useState<{
    label: string;
    format: "vtt" | "ass";
    cues: VttCue[];
    rawText?: string;
  } | null>(null);

  // Advanced cinema & YouTube-grade player features
  const [audioBoost, setAudioBoost] = useState<1 | 1.5 | 2>(1);
  const audioBoostRef = useRef<1 | 1.5 | 2>(1);
  audioBoostRef.current = audioBoost;
  const [stableVolume, setStableVolume] = useState(false);
  const stableVolumeRef = useRef(false);
  stableVolumeRef.current = stableVolume;
  const [loopVideo, setLoopVideo] = useState(false);
  const [localAmbient, setLocalAmbient] = useState(ambientMode);
  const [fitMode, setFitMode] = useState<VideoFitMode>("contain");
  const [colorProfile, setColorProfile] = useState<CinemaColorProfile>("standard");
  const [abLoop, setAbLoop] = useState<AbLoopState>({ a: null, b: null });
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [screenshotBurnSubs, setScreenshotBurnSubs] = useState(true);
  const [brightness, setBrightness] = useState(1);
  const [sleepTimer, setSleepTimer] = useState<SleepTimerOption>("off");
  const [sleepEndsAt, setSleepEndsAt] = useState<number | null>(null);
  const [showStats, setShowStats] = useState(false);
  const [rippleSeek, setRippleSeek] = useState<{ side: "left" | "right"; accum: number; key: number } | null>(null);
  const [bezelFlash, setBezelFlash] = useState<{ kind: "play" | "pause" | "mute" | "unmute"; key: number } | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [fineScrubbing, setFineScrubbing] = useState(false);
  const [timelineInteracted, setTimelineInteracted] = useState(false);
  const [storyboardLookup, setStoryboardLookup] = useState<((sec: number) => ThumbnailCue | null) | null>(
    null
  );
  const [flashAttenuation, setFlashAttenuation] = useState(0);
  const flashAttenuationRef = useRef(0);
  flashAttenuationRef.current = flashAttenuation;
  const [hypeHeatmapPath, setHypeHeatmapPath] = useState<string | null>(null);
  const [watchPartyOpen, setWatchPartyOpen] = useState(false);
  const [partyCode, setPartyCode] = useState<string | null>(null);
  const [partyRole, setPartyRole] = useState<WatchPartyRole>("host");
  const [partyStatus, setPartyStatus] = useState<WatchPartyStatus>("idle");
  const [partyReason, setPartyReason] = useState<string | null>(null);
  const [partyParticipants, setPartyParticipants] = useState<WatchPartyParticipant[]>([]);
  const [partyControlMode, setPartyControlMode] = useState<WatchPartyControlMode>("host-only");
  const [partyQueue, setPartyQueue] = useState<WatchPartyQueueItem[]>([]);
  const [partyChat, setPartyChat] = useState<WatchPartyChatMessage[]>([]);
  const [partyUnreadChat, setPartyUnreadChat] = useState(0);
  const [partyPoll, setPartyPoll] = useState<WatchPartyPoll | null>(null);
  const [floatingReactions, setFloatingReactions] = useState<(WatchPartyReactionEvent & { leftPct: number })[]>([]);
  const watchPartySessionRef = useRef<WatchPartySession | null>(null);
  const partyRoleRef = useRef<WatchPartyRole>(partyRole);
  partyRoleRef.current = partyRole;
  const partyControlModeRef = useRef<WatchPartyControlMode>(partyControlMode);
  partyControlModeRef.current = partyControlMode;
  const partyQueueRef = useRef<WatchPartyQueueItem[]>(partyQueue);
  partyQueueRef.current = partyQueue;
  const watchPartyOpenRef = useRef<boolean>(watchPartyOpen);
  watchPartyOpenRef.current = watchPartyOpen;
  const suppressPartyBroadcastRef = useRef(false);
  const driftResetTimerRef = useRef<number | null>(null);

  const handleTimelineInteract = useCallback(() => {
    setTimelineInteracted(true);
  }, []);
  const rippleTimerRef = useRef<number | null>(null);
  const bezelTimerRef = useRef<number | null>(null);
  const estimatedFrameDurationRef = useRef<number | null>(null);

  const effectiveAmbient = (onToggleAmbientMode ? ambientMode : localAmbient) && !audioOnlyMode;
  // Phase 3: 120Hz Liquid Glass Pacing signals (scrubbing, menu transitions, scroll)
  // Guarded so idle/upscaler-off playback incurs zero scroll/menu listener overhead.
  const gpuPacingNeeded = anime4kPreset !== "off" || effectiveAmbient;
  useEffect(() => {
    if (!gpuPacingNeeded) {
      getSharedZenkaiGpuHub().pacing.setScrubbing(false);
      return;
    }
    getSharedZenkaiGpuHub().pacing.setScrubbing(dragging);
    return () => {
      getSharedZenkaiGpuHub().pacing.setScrubbing(false);
    };
  }, [dragging, gpuPacingNeeded]);

  useEffect(() => {
    if (prevMenuForPacingRef.current !== menu) {
      prevMenuForPacingRef.current = menu;
      if (gpuPacingNeeded) {
        getSharedZenkaiGpuHub().pacing.deferForTransition(300, "sheet-transition");
      }
    }
  }, [menu, gpuPacingNeeded]);

  useEffect(() => {
    if (!gpuPacingNeeded || typeof window === "undefined") return;
    const onScroll = () => {
      getSharedZenkaiGpuHub().pacing.setScrolling(true);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
    };
  }, [gpuPacingNeeded]);
  const toggleAmbient = useCallback(() => {
    if (onToggleAmbientMode) {
      onToggleAmbientMode();
    } else {
      setLocalAmbient((v) => !v);
    }
  }, [onToggleAmbientMode]);

  const abLoopRef = useRef(abLoop);
  abLoopRef.current = abLoop;
  const colorProfileRef = useRef(colorProfile);
  colorProfileRef.current = colorProfile;

  const durationBucket = duration > 30 ? Math.max(30, Math.round(duration / 30) * 30) : 0;

  useEffect(() => {
    setAniSkipMarkers([]);
    setAniSkipSettled(false);
  }, [malId, episodeNumber]);

  /* Lazily load AniSkip only after video metadata reports a valid duration > 30s */
  useEffect(() => {
    if (!malId || malId <= 0 || !episodeNumber || episodeNumber <= 0 || durationBucket <= 0) {
      setAniSkipSettled(true);
      return;
    }
    let alive = true;
    setAniSkipSettled(false);
    const controller = createAbortController();
    void import("@/lib/aniskip")
      .then(({ fetchAniSkipMarkers }) =>
        fetchAniSkipMarkers({
          malId,
          ep: episodeNumber,
          duration: durationRef.current || durationBucket,
          signal: controller.signal,
        })
      )
      .then((markers) => {
        if (!alive) return;
        setAniSkipMarkers(markers);
        setAniSkipSettled(true);
      })
      .catch(() => {
        if (alive) setAniSkipSettled(true);
      });

    return () => {
      alive = false;
      controller.abort();
    };
  }, [malId, episodeNumber, durationBucket]);

  const providerSkipMarkers = useMemo(() => {
    const base = skipMarkersFromProviderSpans(intro, outro);
    if (!propSkipMarkers || !propSkipMarkers.length) return base;
    return mergeSkipMarkers(base, propSkipMarkers);
  }, [intro, outro, propSkipMarkers]);

  const mergedSkipMarkers = useMemo(
    () => mergeSkipMarkers(providerSkipMarkers, aniSkipMarkers),
    [providerSkipMarkers, aniSkipMarkers]
  );

  /* Lazy client-side Audio-Fingerprint OP/ED detector & reference learner:
     - Only attaches after a real user gesture and when Web Audio CORS is safe, so autoplay is never muted.
     - When AniSkip/provider OP/ED markers exist, lazily capture & persist missing series
       references via SeriesFingerprintStore.saveReference() so subsequent episodes match.
     - When no OP/ED markers exist, detect via stored cross-episode references or heuristics
       and persist newly detected OP/ED segments for future episodes. */
  useEffect(() => {
    if (
      durationBucket <= 0 ||
      !aniSkipSettled ||
      !videoRef.current ||
      (!hasUserGesture && !hasUserGestureRef.current) ||
      !canAttachWebAudio(videoRef.current)
    ) {
      return;
    }
    let alive = true;
    const videoEl = videoRef.current;
    const seriesKey = malId ? `mal:${malId}` : animeId ? `anime:${animeId}` : episodeKey || title;
    const knownOpEdMarkers = mergedSkipMarkers.filter(
      (m) =>
        m.type === "op" ||
        m.type === "mixed-op" ||
        m.type === "ed" ||
        m.type === "mixed-ed"
    );
    let checkTimer: number | null = null;
    let localCollector: AudioFingerprintCollector | null = null;

    void import("@/lib/audioFingerprintSkip")
      .then(
        ({
          createAudioFingerprintCollector,
          saveMarkerFingerprintReferences,
          SeriesFingerprintStore,
          toSkipMarkers,
        }) => {
          if (!alive) return;
          const store = new SeriesFingerprintStore();
          fpStoreRef.current = store;
          fpSeriesKeyRef.current = seriesKey;
          const existingRefs = store.getReferences(seriesKey);
          const missingKnownMarkers = knownOpEdMarkers.filter((m) => {
            const isOp = m.type === "op" || m.type === "mixed-op";
            return isOp ? !existingRefs.op : !existingRefs.ed;
          });

          // Zero overhead on subsequent episodes once all known OP/ED references are stored
          if (knownOpEdMarkers.length > 0 && missingKnownMarkers.length === 0) {
            return;
          }

          const collector = createAudioFingerprintCollector({ video: videoEl });
          if (!collector.start()) return;
          localCollector = collector;
          fpCollectorRef.current = collector;

          checkTimer = window.setInterval(() => {
            if (!alive || collector.corsTainted) {
              if (checkTimer !== null) window.clearInterval(checkTimer);
              checkTimer = null;
              collector.dispose();
              if (fpCollectorRef.current === collector) fpCollectorRef.current = null;
              return;
            }

            if (missingKnownMarkers.length > 0) {
              const saved = saveMarkerFingerprintReferences(
                store,
                seriesKey,
                collector.getFingerprint(),
                missingKnownMarkers
              );
              if (saved.length > 0) {
                const updatedRefs = store.getReferences(seriesKey);
                const stillMissing = knownOpEdMarkers.some((m) => {
                  const isOp = m.type === "op" || m.type === "mixed-op";
                  return isOp ? !updatedRefs.op : !updatedRefs.ed;
                });
                if (!stillMissing) {
                  if (checkTimer !== null) window.clearInterval(checkTimer);
                  checkTimer = null;
                  collector.dispose();
                  if (fpCollectorRef.current === collector) fpCollectorRef.current = null;
                }
              }
              return;
            }

            if (collector.frameCount < 180) return;
            const refs = store.getReferences(seriesKey);
            const windows = collector.detect(refs);
            if (windows.length > 0) {
              const detected = toSkipMarkers(windows);
              saveMarkerFingerprintReferences(
                store,
                seriesKey,
                collector.getFingerprint(),
                detected
              );
              setAniSkipMarkers((prev) => (prev.length > 0 ? prev : detected));
              if (checkTimer !== null) window.clearInterval(checkTimer);
              checkTimer = null;
              collector.dispose();
              if (fpCollectorRef.current === collector) fpCollectorRef.current = null;
            }
          }, 15_000);
        }
      )
      .catch(() => undefined);

    return () => {
      alive = false;
      if (checkTimer !== null) {
        window.clearInterval(checkTimer);
        checkTimer = null;
      }
      if (localCollector) {
        localCollector.dispose();
        if (fpCollectorRef.current === localCollector) {
          fpCollectorRef.current = null;
        }
      }
    };
  }, [durationBucket, aniSkipSettled, hasUserGesture, malId, animeId, episodeKey, title, mergedSkipMarkers]);

  const persistConfirmedSkipReference = useCallback(
    (marker: { type: SkipMarkerType; start: number; end: number }) => {
      const collector = fpCollectorRef.current;
      const store = fpStoreRef.current;
      const seriesKey = fpSeriesKeyRef.current;
      if (!collector || !store || !seriesKey || collector.corsTainted || collector.frameCount < 10) {
        return;
      }
      const isOpOrEd =
        marker.type === "op" ||
        marker.type === "mixed-op" ||
        marker.type === "ed" ||
        marker.type === "mixed-ed";
      if (!isOpOrEd || marker.end <= marker.start + 15) return;
      void import("@/lib/audioFingerprintSkip")
        .then(({ saveMarkerFingerprintReferences }) => {
          saveMarkerFingerprintReferences(store, seriesKey, collector.getFingerprint(), [marker]);
        })
        .catch(() => undefined);
    },
    []
  );

  const chapters = useMemo(
    () => buildPlayerChapters(duration, mergedSkipMarkers),
    [duration, mergedSkipMarkers]
  );

  const safeTracks = useMemo(() => tracks.filter((t) => isSafeHttps(t.url)), [tracks]);

  const defaultTrackUrl = useMemo(() => {
    if (subtitlesPrefs.enabledMode === "off" || !safeTracks.length) return "off";
    if (subtitlesPrefs.enabledMode === "sub" && lang === "dub") return "off";
    return pickSubtitleTrack(safeTracks, lang)?.url ?? "off";
  }, [safeTracks, lang, subtitlesPrefs.enabledMode]);

  const [activeTrackUrl, setActiveTrackUrl] = useState<string>(defaultTrackUrl);
  const [cues, setCues] = useState<VttCue[]>([]);

  /* Lazily load Japanese tokenizer only when Immersion Studio is opened so core bundle stays lean */
  useEffect(() => {
    if (!immersionOpen || immersionTokenizer) return;
    let alive = true;
    void import("@/lib/immersionStudio")
      .then(({ tokenizeJapanese }) => {
        if (alive) {
          setImmersionTokenizer(() => tokenizeJapanese);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [immersionOpen, immersionTokenizer]);

  /* Immersion Studio Smart Speed: dynamically speed up during non-dialogue subtitle gaps
     and restore normal playback rate during dialogue cues, when disabled, or when subs are unavailable. */
  const smartSpeedEnabled = Boolean(smartSpeedConfig?.enabled);
  useEffect(() => {
    const video = videoRef.current;
    const restoreNormalRate = () => {
      const currentVideo = videoRef.current;
      if (smartSpeedAppliedRef.current && currentVideo && !holdActiveRef.current) {
        const normalSpeed = speedRef.current;
        if (Math.abs(currentVideo.playbackRate - normalSpeed) > 0.005) {
          currentVideo.playbackRate = normalSpeed;
        }
      }
      smartSpeedAppliedRef.current = false;
    };

    const subtitlesAvailable = activeTrackUrl !== "off" && cues.length > 0;
    if (!smartSpeedEnabled || !subtitlesAvailable) {
      if (video || smartSpeedAppliedRef.current) {
        restoreNormalRate();
      }
      return;
    }

    let alive = true;
    let unsubscribe: (() => void) | null = null;

    void import("@/lib/immersionStudio")
      .then(({ resolveSmartSpeedPlaybackRate }) => {
        if (!alive) return;
        const syncSmartSpeedRate = () => {
          const currentVideo = videoRef.current;
          if (!currentVideo) return;
          const targetRate = resolveSmartSpeedPlaybackRate({
            cues,
            currentTimeSec: clockStore.getCurrentTime() - sessionSubOffsetRef.current,
            baseSpeed: speedRef.current,
            smartSpeedConfig,
            subtitlesAvailable: activeTrackUrl !== "off" && cues.length > 0,
            holdBoostActive: holdActiveRef.current,
          });
          if (targetRate === null) return;
          smartSpeedAppliedRef.current = true;
          if (Math.abs(currentVideo.playbackRate - targetRate) > 0.005) {
            currentVideo.playbackRate = targetRate;
          }
        };
        syncSmartSpeedRate();
        unsubscribe = clockStore.subscribeTime(syncSmartSpeedRate);
      })
      .catch(() => undefined);

    return () => {
      alive = false;
      unsubscribe?.();
      restoreNormalRate();
    };
  }, [smartSpeedEnabled, smartSpeedConfig, activeTrackUrl, cues, speed, clockStore, activeSlot]);

  useEffect(() => {
    setActiveTrackUrl(defaultTrackUrl);
  }, [defaultTrackUrl, lang, safeTracks]);

  const activeSubtitleLabel = useMemo(() => {
    if (activeTrackUrl === "__local__") return customSubTrack?.label || "Custom subtitles";
    return safeTracks.find((t) => t.url === activeTrackUrl)?.label || "Subtitles";
  }, [activeTrackUrl, customSubTrack, safeTracks]);

  const { pipSupported, isPip, togglePip } = usePictureInPicture({
    videoRef,
    activeTrackUrl,
    cues,
    subtitleOffset: sessionSubOffset,
    subtitleLabel: activeSubtitleLabel,
  });

  /* Reset per-episode subtitle timing offset when changing episode or effective default */
  useEffect(() => {
    setSessionSubOffset(effectiveAnimePrefs.subtitleOffset);
  }, [episodeKey, playlist, effectiveAnimePrefs.subtitleOffset]);

  /* Propagate live timing offset to active WASM ASS renderer */
  useEffect(() => {
    assRendererRef.current?.setTimeOffset(sessionSubOffset);
  }, [sessionSubOffset]);

  /* Delay showing buffering label so quick 100ms seeks never flicker */
  useEffect(() => {
    if (!buffering) {
      setLongBuffering(false);
      return;
    }
    const timer = window.setTimeout(() => setLongBuffering(true), 900);
    return () => window.clearTimeout(timer);
  }, [buffering]);

  /* Dual-path subtitle loader: WebVTT/SRT -> React overlay; ASS/SSA -> lazy WASM libass */
  useEffect(() => {
    const disposeAss = () => {
      if (assRendererRef.current) {
        assRendererRef.current.dispose();
        assRendererRef.current = null;
      }
    };

    if (!activeTrackUrl || activeTrackUrl === "off") {
      disposeAss();
      originalCuesRef.current = [];
      setAutoTranslateLang(null);
      setCues([]);
      return;
    }
    setAutoTranslateLang(null);

    let alive = true;
    const controller = createAbortController();

    const activateAss = async (assText: string) => {
      disposeAss();
      const video = videoRef.current;
      if (!video || !alive) return;
      try {
        const { mountAssRenderer } = await import("@/lib/assRenderer");
        if (!alive) return;
        const resolvedTier =
          performancePrefs.liteGlass || performancePrefs.graphicsTier === "lite"
            ? "lite"
            : performancePrefs.graphicsTier === "full"
              ? "full"
              : "balanced";
        const handle = await mountAssRenderer({
          video,
          subContent: assText,
          timeOffset: sessionSubOffsetRef.current,
          graphicsTier: resolvedTier,
          onFallback: (fallbackCues) => {
            if (!alive) return;
            assRendererRef.current = null;
            setCues(fallbackCues);
          },
        });
        if (!alive) {
          handle.dispose();
          return;
        }
        if (handle.mode === "fallback") {
          assRendererRef.current = null;
          setCues(handle.fallbackCues ?? []);
        } else {
          assRendererRef.current = handle;
          setCues([]);
        }
      } catch {
        if (alive) {
          disposeAss();
          setCues([]);
        }
      }
    };

    if (activeTrackUrl === "__local__" && customSubTrack) {
      if (customSubTrack.format === "ass" && customSubTrack.rawText) {
        void activateAss(customSubTrack.rawText);
      } else {
        disposeAss();
        originalCuesRef.current = customSubTrack.cues;
        setCues(customSubTrack.cues);
      }
      return () => {
        alive = false;
        disposeAss();
      };
    }

    const urlLooksAss = isAssTrackUrl(activeTrackUrl);
    fetch(relayedAsset(activeTrackUrl), {
      signal: controller.signal,
      ...(isCrossOriginApi() ? { credentials: "omit", mode: "cors" } : {}),
    })
      .then((res) => (res.ok ? res.text() : ""))
      .then((text) => {
        if (!alive) return;
        if (!text) {
          disposeAss();
          setCues([]);
          return;
        }
        if (urlLooksAss || isAssContent(text)) {
          void activateAss(text);
        } else {
          disposeAss();
          const parsed = parseVttCues(text);
          originalCuesRef.current = parsed;
          setCues(parsed);
        }
      })
      .catch(() => {
        if (alive) {
          disposeAss();
          setCues([]);
        }
      });

    return () => {
      alive = false;
      controller.abort();
      disposeAss();
    };
  }, [activeTrackUrl, customSubTrack, performancePrefs.graphicsTier, performancePrefs.liteGlass, activeSlot]);

  /* Lazily load storyboard VTT only when metadata is ready or timeline is interacted with */
  const storyboardReadyToLoad = duration > 0 || timelineInteracted;
  useEffect(() => {
    setStoryboardLookup(null);
    const trimmed = typeof thumbnails === "string" ? thumbnails.trim() : "";
    if (!trimmed || !isSafeHttps(trimmed) || !storyboardReadyToLoad) {
      return;
    }
    let alive = true;
    const controller = createAbortController();
    void import("@/lib/thumbnails")
      .then((mod) =>
        mod
          .fetchStoryboardVtt(trimmed, {
            preferRelay,
            relayUrl: relayedAsset,
            relayInit: isCrossOriginApi() ? { credentials: "omit", mode: "cors" } : undefined,
            signal: controller.signal,
          })
          .then((cues) => {
            if (!alive || !cues.length) return;
            setStoryboardLookup(() => (sec: number) => mod.findThumbnailCue(cues, sec));
          })
      )
      .catch(() => {
        /* degrade silently to text-only timeline pill */
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [thumbnails, playlist, episodeKey, preferRelay, storyboardReadyToLoad]);

  /* Smart persistent auto-hide: NEVER vanishes while paused, pinned, hovered (desktop),
     focused, dragging, or while any menu/sheet is open. Ignores synthetic touch mouseleave! */
  const clearHideTimers = useCallback(() => {
    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (leaveTimerRef.current) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  const hasBlockingOverlay =
    menu !== null ||
    contextMenu !== null ||
    watchPartyOpen ||
    showShortcuts ||
    immersionOpen ||
    recapOpen ||
    signLensOpen ||
    quoteCardOpen ||
    companionRemoteOpen;

  const closeAllOverlays = useCallback(() => {
    setMenu(null);
    setContextMenu(null);
    setWatchPartyOpen(false);
    setShowShortcuts(false);
    setImmersionOpen(false);
    setRecapOpen(false);
    setSignLensOpen(false);
    setQuoteCardOpen(false);
    setCompanionRemoteOpen(false);
  }, []);

  const toggleMenuExclusive = useCallback((target: ActiveMenu) => {
    if (isAndroidPipRef.current) return;
    setContextMenu(null);
    setWatchPartyOpen(false);
    setShowShortcuts(false);
    setImmersionOpen(false);
    setRecapOpen(false);
    setSignLensOpen(false);
    setQuoteCardOpen(false);
    setCompanionRemoteOpen(false);
    setMenu((current) => (current === target ? null : target));
  }, []);

  const scheduleHide = useCallback(
    (forcePlaying?: boolean) => {
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
      const isNowPlaying = forcePlaying ?? playing;
      if (
        !isNowPlaying ||
        pinControls ||
        hasBlockingOverlay ||
        dragging ||
        volumeDragActiveRef.current ||
        hoveringControlsRef.current ||
        focusedControlsRef.current
      ) {
        return;
      }
      const delay = isCoarsePointer() ? TOUCH_IDLE_MS : DESKTOP_IDLE_MS;
      hideTimerRef.current = window.setTimeout(() => {
        if (pinControls || hoveringControlsRef.current || focusedControlsRef.current) return;
        setControlsVisible(false);
      }, delay);
    },
    [playing, pinControls, hasBlockingOverlay, dragging]
  );

  const revealControls = useCallback(() => {
    if (isAndroidPipRef.current) return;
    if (leaveTimerRef.current) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setControlsVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    if (isAndroidPip) {
      clearHideTimers();
      setControlsVisible(false);
      return;
    }
    if (!playing || pinControls || hasBlockingOverlay || dragging) {
      clearHideTimers();
      setControlsVisible(true);
      return;
    }
    scheduleHide(true);
    return clearHideTimers;
  }, [isAndroidPip, playing, pinControls, hasBlockingOverlay, dragging, scheduleHide, clearHideTimers]);

  /* Android native PiP mode bridge: hide all web chrome/scrims/drawers on entry,
     restore normal HUD cleanly on exit without interrupting playback. */
  useEffect(() => {
    const syncPipMode = (active: boolean) => {
      isAndroidPipRef.current = active;
      setIsAndroidPip(active);
      if (active) {
        clearHideTimers();
        closeAllOverlays();
        setShowStats(false);
        setControlsVisible(false);
      } else {
        setControlsVisible(true);
      }
    };
    if (isAndroidPipActive()) {
      syncPipMode(true);
    }
    return subscribeAndroidPipMode(syncPipMode);
  }, [clearHideTimers, closeAllOverlays]);

  /* Dismiss floating player popovers/menus when clicking outside the player container */
  useEffect(() => {
    if (menu === null && !watchPartyOpen && !contextMenu) return;
    const onOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-player-overlay="true"]')) return;
      setMenu(null);
      setWatchPartyOpen(false);
      setContextMenu(null);
    };
    document.addEventListener("pointerdown", onOutsidePointerDown);
    return () => {
      document.removeEventListener("pointerdown", onOutsidePointerDown);
    };
  }, [menu, watchPartyOpen, contextMenu]);

  const onControlsPointerEnter = useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType === "touch" || isCoarsePointer()) {
        revealControls();
        return;
      }
      hoveringControlsRef.current = true;
      clearHideTimers();
      setControlsVisible(true);
    },
    [clearHideTimers, revealControls]
  );

  const onControlsPointerLeave = useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType === "touch" || isCoarsePointer()) return;
      hoveringControlsRef.current = false;
      scheduleHide();
    },
    [scheduleHide]
  );

  const onControlsFocusCapture = useCallback(() => {
    focusedControlsRef.current = true;
    clearHideTimers();
    setControlsVisible(true);
  }, [clearHideTimers]);

  const onControlsBlurCapture = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      focusedControlsRef.current = false;
      scheduleHide();
    },
    [scheduleHide]
  );

  /* Transient visual feedback badge for seeks, volume, speed & auto-skips */
  const flashBadge = useCallback((text: string, side: "left" | "right" | "center" = "center") => {
    if (!isMountedRef.current) return;
    setSeekBadge({ text, side });
    if (seekFeedbackTimerRef.current) window.clearTimeout(seekFeedbackTimerRef.current);
    seekFeedbackTimerRef.current = window.setTimeout(() => setSeekBadge(null), 850);
  }, []);

  const flashBezel = useCallback((kind: "play" | "pause" | "mute" | "unmute") => {
    setBezelFlash({ kind, key: Date.now() });
    if (bezelTimerRef.current) window.clearTimeout(bezelTimerRef.current);
    bezelTimerRef.current = window.setTimeout(() => setBezelFlash(null), 460);
  }, []);

  const flashRipple = useCallback((side: "left" | "right", accum: number) => {
    setRippleSeek({ side, accum, key: Date.now() });
    if (rippleTimerRef.current) window.clearTimeout(rippleTimerRef.current);
    rippleTimerRef.current = window.setTimeout(() => setRippleSeek(null), 700);
  }, []);

  const notifyAmbientLive = useCallback(
    (active: boolean) => {
      if (ambientLiveNotifiedRef.current === active) return;
      ambientLiveNotifiedRef.current = active;
      onAmbientLiveChange?.(active);
    },
    [onAmbientLiveChange]
  );

  const showLockHint = useCallback((durationMs: number) => {
    setLockHint(true);
    if (lockHintTimerRef.current !== null) {
      window.clearTimeout(lockHintTimerRef.current);
    }
    lockHintTimerRef.current = window.setTimeout(() => {
      lockHintTimerRef.current = null;
      setLockHint(false);
    }, durationMs);
  }, []);

  /* Ambient Mode live canvas color sampler (~3fps, direct DOM styling, gated off on Android/mobile/liteGlass/fullscreen/miniplayer) */
  useEffect(() => {
    const nativeAndroid = isCapacitorAndroid(
      typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : null
    );
    const canSampleAmbient = shouldRunAmbientSampler({
      effectiveAmbient,
      playing,
      isFullscreen,
      isMiniplayer,
      nativeAndroid,
      coarsePointer: isCoarsePointer(),
      tainted: ambientTaintedRef.current,
    });
    const activeGraphicsTier =
      typeof document !== "undefined"
        ? document.documentElement.dataset.graphicsTier
        : performancePrefs.liteGlass || performancePrefs.graphicsTier === "lite"
          ? "lite"
          : undefined;
    const canSampleFlashGuard = shouldRunFlashGuardSampler({
      flashGuard: performancePrefs.flashGuard,
      playing,
      nativeAndroid,
      graphicsTier: activeGraphicsTier,
      tainted: ambientTaintedRef.current,
    });
    const canSampleSubVision = shouldRunSubVisionSampler({
      enabled: subtitlesPrefs.adaptiveContrast,
      hasSubtitles: activeTrackUrl !== "off" && cues.length > 0,
      playing,
      nativeAndroid,
      graphicsTier: activeGraphicsTier,
      tainted: ambientTaintedRef.current,
    });

    if (!canSampleAmbient) {
      clearAmbientGlowElement(ambientGlowRef?.current ?? null);
      notifyAmbientLive(false);
    }
    if (!canSampleFlashGuard) {
      setFlashAttenuation(0);
    }
    if (!canSampleSubVision) {
      subtitleVisionStore.set(null);
    }
    if (!canSampleAmbient && !canSampleFlashGuard && !canSampleSubVision) {
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    const stop = startAmbientSampler({
      video,
      getGlowElement: () => (canSampleAmbient ? ambientGlowRef?.current ?? null : null),
      fourZone: Boolean(fourZoneAmbilight && canSampleAmbient),
      flashGuard: canSampleFlashGuard,
      adaptiveSubtitles: canSampleSubVision,
      gpuHub: getSharedZenkaiGpuHub(),
      enable24HzTap: canSampleFlashGuard,
      onFlashAttenuation: (atten) => {
        if (isMountedRef.current) setFlashAttenuation(atten);
      },
      onSubtitleVision: (vision) => {
        if (isMountedRef.current) subtitleVisionStore.set(vision);
      },
      onSample: () => {
        if (canSampleAmbient) notifyAmbientLive(true);
      },
      onTainted: () => {
        ambientTaintedRef.current = true;
        notifyAmbientLive(false);
        if (isMountedRef.current) {
          setFlashAttenuation(0);
          subtitleVisionStore.set(null);
        }
      },
    });
    return () => {
      stop();
      clearAmbientGlowElement(ambientGlowRef?.current ?? null);
      notifyAmbientLive(false);
      setFlashAttenuation(0);
      subtitleVisionStore.set(null);
    };
  }, [
    effectiveAmbient,
    fourZoneAmbilight,
    performancePrefs.flashGuard,
    subtitlesPrefs.adaptiveContrast,
    subtitleVisionStore,
    activeTrackUrl,
    cues.length,
    playing,
    isFullscreen,
    isMiniplayer,
    playlist,
    ambientGlowRef,
    notifyAmbientLive,
    activeSlot,
  ]);

  /* Wave 2B Track 4: Lazy Adaptive Device Governor (single instance per mount; keeps hysteresis intact) */
  useEffect(() => {
    let alive = true;
    let stopGov: (() => void) | null = null;
    void import("@/lib/deviceGovernor")
      .then(({ createDeviceGovernor }) => {
        if (!alive) return;
        const gov = createDeviceGovernor();
        deviceGovernorRef.current = gov;
        if (videoRef.current) {
          gov.attachVideo(videoRef.current as unknown as import("@/lib/deviceGovernor").VideoElementLike);
        }
        const unsub = gov.subscribe((policy) => {
          governorMaxHeightRef.current = policy.abrMaxHeight;
          const hlsInst = hlsRef.current;
          if (hlsInst && hlsInst.levels?.length && selectedLevelRef.current === -1) {
            const sorted = hlsInst.levels
              .map((l, idx) => ({ index: idx, height: l.height || 0 }))
              .sort((a, b) => b.height - a.height);
            hlsInst.autoLevelCapping = resolveAutoLevelCapping(
              sorted,
              typeof window !== "undefined" ? (window as unknown as HlsRuntimeWindowLike) : null,
              policy.abrMaxHeight
            );
          }
        });
        stopGov = () => {
          unsub();
          gov.destroy();
          if (deviceGovernorRef.current === gov) {
            deviceGovernorRef.current = null;
          }
        };
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stopGov?.();
    };
  }, []);

  useEffect(() => {
    const gov = deviceGovernorRef.current;
    if (gov && videoRef.current) {
      gov.attachVideo(videoRef.current as unknown as import("@/lib/deviceGovernor").VideoElementLike);
    }
  }, [activeSlot]);

  /* Gate dual-<video> gapless binge standby decoder off on lite / low-RAM Android (<= 3 GB)
     to prevent hardware MediaCodec exhaustion on constrained devices. */
  const allowStandbyDecoder = useMemo(() => {
    if (liteGlassPref) return false;
    if (typeof document !== "undefined" && document.documentElement.dataset.liteGlass === "on") {
      return false;
    }
    if (typeof window !== "undefined") {
      const telemetry = (window as Window & {
        __ZENKAI_ANDROID_TELEMETRY__?: { totalMemGb?: number };
      }).__ZENKAI_ANDROID_TELEMETRY__;
      if (typeof telemetry?.totalMemGb === "number" && telemetry.totalMemGb <= 3) {
        return false;
      }
    }
    if (typeof navigator !== "undefined") {
      const ua = navigator.userAgent || "";
      const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
      if (/Android/i.test(ua) && typeof mem === "number" && mem <= 3) {
        return false;
      }
    }
    return true;
  }, [liteGlassPref]);

  /* Track first real user interaction on the player so Web Audio never attaches during ungestured autoplay */
  useEffect(() => {
    const el = containerRef.current;
    if (!el || hasUserGestureRef.current) return;
    const markGesture = () => {
      if (hasUserGestureRef.current) return;
      hasUserGestureRef.current = true;
      setHasUserGesture(true);
    };
    el.addEventListener("pointerdown", markGesture, { capture: true, passive: true });
    el.addEventListener("touchstart", markGesture, { capture: true, passive: true });
    el.addEventListener("keydown", markGesture, { capture: true, passive: true });
    el.addEventListener("click", markGesture, { capture: true, passive: true });
    return () => {
      el.removeEventListener("pointerdown", markGesture, { capture: true });
      el.removeEventListener("touchstart", markGesture, { capture: true });
      el.removeEventListener("keydown", markGesture, { capture: true });
      el.removeEventListener("click", markGesture, { capture: true });
    };
  }, []);

  const detachVideoSlotSource = useCallback((videoEl: HTMLVideoElement) => {
    const standbyEntry = standbyHlsMapRef.current.get(videoEl);
    if (standbyEntry) {
      standbyHlsMapRef.current.delete(videoEl);
      try {
        standbyEntry.cleanupPrewarmListeners();
      } catch {
        /* ignore */
      }
      try {
        standbyEntry.hls.destroy();
      } catch {
        /* ignore */
      }
    }
    if (hlsRef.current && hlsRef.current.media === videoEl) {
      const outgoingHls = hlsRef.current;
      hlsRef.current = null;
      try {
        outgoingHls.destroy();
      } catch {
        /* ignore */
      }
    }
    try {
      if (!videoEl.paused) {
        videoEl.pause();
      }
    } catch {
      /* ignore */
    }
    try {
      videoEl.removeAttribute("src");
      videoEl.load();
    } catch {
      /* ignore */
    }
  }, []);

  const attachStandbyVideoSource = useCallback(
    async (
      video: import("@/lib/gaplessBinge").BingeVideoElement,
      source: import("@/lib/gaplessBinge").PrewarmSourceSpec,
      signal: AbortSignal | undefined
    ) => {
      const videoEl = video as unknown as HTMLVideoElement;
      detachVideoSlotSource(videoEl);
      if (!source.url || !isSafeHttps(source.url)) {
        throw new Error("Unsafe standby stream URL");
      }
      if (signal?.aborted) return;

      const nativeAndroid = isCapacitorAndroid(
        typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : null
      );
      const crossOriginApi = isCrossOriginApi();
      const isLocalOrBlob = /^(?:blob:|capacitor:\/\/|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))/i.test(
        source.url.trim()
      );
      let throughRelay = !isLocalOrBlob && (preferRelay || nativeAndroid || hostNeedsRelay(source.url));

      if (isProgressiveVideoUrl(source.url)) {
        videoEl.src = resolveNativeVideoSource(source.url, throughRelay);
        videoEl.load();
        return;
      }

      const module = await preloadHlsEngine();
      const Hls = module.default;
      if (signal?.aborted) return;

      const hlsSupported = Hls.isSupported();
      if (!hlsSupported) {
        videoEl.src = resolveNativeVideoSource(source.url, throughRelay);
        videoEl.load();
        return;
      }

      const normalizeRelayUrl = (rawUrl: string, asPlaylist: boolean): string => {
        let next = rawUrl;
        if (crossOriginApi && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/api\/media/i.test(next)) {
          try {
            const parsed = new URL(next);
            next = apiUrl(`${parsed.pathname}${parsed.search}`);
          } catch {
            // keep original URL
          }
        } else if (next.startsWith("/api/media")) {
          next = apiUrl(next);
        }
        if (asPlaylist && next.includes("/api/media?u=") && !next.includes("pl=1")) {
          next = next.replace("/api/media?u=", "/api/media?pl=1&u=");
        }
        return next;
      };

      const BaseLoader = Hls.DefaultConfig.loader;
      class StandbyPlaylistLoader extends BaseLoader {
        override load(
          context: Parameters<InstanceType<typeof BaseLoader>["load"]>[0],
          config: Parameters<InstanceType<typeof BaseLoader>["load"]>[1],
          callbacks: Parameters<InstanceType<typeof BaseLoader>["load"]>[2]
        ) {
          if (typeof context?.url === "string") {
            context.url = normalizeRelayUrl(context.url, true);
          }
          super.load(context, config, callbacks);
        }
      }

      void warmOpfsPreCacheManager();
      class StandbyFragLoader extends BaseLoader {
        private aborted = false;
        private destroyed = false;

        override abort() {
          this.aborted = true;
          super.abort();
        }

        override destroy() {
          this.destroyed = true;
          this.aborted = true;
          super.destroy();
        }

        override load(
          context: Parameters<InstanceType<typeof BaseLoader>["load"]>[0],
          config: Parameters<InstanceType<typeof BaseLoader>["load"]>[1],
          callbacks: Parameters<InstanceType<typeof BaseLoader>["load"]>[2]
        ) {
          this.aborted = false;
          const rawUrl = typeof context?.url === "string" ? context.url : "";
          if (rawUrl) {
            context.url = normalizeRelayUrl(rawUrl, false);
          }
          const normalizedUrl = typeof context?.url === "string" ? context.url : "";

          const deliverCachedBytes = (buffer: ArrayBuffer) => {
            if (this.aborted || this.destroyed) return;
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            const len = buffer.byteLength;
            const stats = {
              aborted: false,
              loaded: len,
              total: len,
              chunkCount: 1,
              bwEstimate: 0,
              retry: 0,
              loading: { start: now, first: now, end: now },
              parsing: { start: 0, end: 0 },
              buffering: { start: 0, first: 0, end: 0 },
            } as unknown as Parameters<NonNullable<typeof callbacks>["onSuccess"]>[1];
            callbacks?.onSuccess({ url: normalizedUrl || rawUrl, data: buffer }, stats, context, null);
          };

          const sharedOpfsCache = cachedOpfsManager;
          const l1Hit =
            (sharedOpfsCache && rawUrl ? sharedOpfsCache.getCachedSegmentSync(rawUrl) : null) ??
            (sharedOpfsCache && normalizedUrl && normalizedUrl !== rawUrl
              ? sharedOpfsCache.getCachedSegmentSync(normalizedUrl)
              : null);
          if (l1Hit && l1Hit.data.byteLength > 0) {
            void Promise.resolve().then(() => {
              deliverCachedBytes(l1Hit.data);
            });
            return;
          }

          const cacheKey =
            sharedOpfsCache && rawUrl && sharedOpfsCache.hasCachedSegment(rawUrl)
              ? rawUrl
              : sharedOpfsCache && normalizedUrl && sharedOpfsCache.hasCachedSegment(normalizedUrl)
                ? normalizedUrl
                : null;
          if (sharedOpfsCache && cacheKey) {
            void sharedOpfsCache
              .getCachedSegment(cacheKey)
              .then((cached) => {
                if (this.aborted || this.destroyed) return;
                if (cached && cached.data.byteLength > 0) {
                  deliverCachedBytes(cached.data);
                } else {
                  super.load(context, config, callbacks);
                }
              })
              .catch(() => {
                if (!this.aborted && !this.destroyed) {
                  super.load(context, config, callbacks);
                }
              });
            return;
          }

          super.load(context, config, callbacks);
        }
      }

      const runtimeWin =
        typeof window !== "undefined" ? (window as unknown as HlsRuntimeWindowLike) : null;
      const standbyHls = new Hls({
        ...buildHlsConfig({ win: runtimeWin, startRelayed: throughRelay }),
        maxBufferLength: 6,
        maxMaxBufferLength: 8,
        maxBufferSize: 6 * 1024 * 1024,
        startPosition: typeof source.startTime === "number" && source.startTime > 0 ? source.startTime : -1,
        pLoader: StandbyPlaylistLoader as unknown as NonNullable<typeof Hls.DefaultConfig.pLoader>,
        fLoader: StandbyFragLoader as unknown as NonNullable<typeof Hls.DefaultConfig.fLoader>,
        xhrSetup: (xhr) => {
          xhr.withCredentials = false;
        },
      });

      let prewarmErrorListenerActive = true;
      const onPrewarmError = (_event: string, data: { type?: string; fatal?: boolean; details?: string }) => {
        if (!prewarmErrorListenerActive) return;
        if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          !throughRelay &&
          (data.fatal || data.details === "manifestLoadError" || data.details === "levelLoadError")
        ) {
          markHostNeedsRelay(source.url);
          if (isRemoteWebRelay({ throughRelay: true, win: runtimeWin })) {
            // Never speculatively pre-warm next-episode segments over the remote web relay.
            detachVideoSlotSource(videoEl);
            return;
          }
          throughRelay = true;
          const mapEntry = standbyHlsMapRef.current.get(videoEl);
          if (mapEntry) mapEntry.throughRelay = true;
          standbyHls.loadSource(relayedPlaylist(source.url));
          return;
        }
        if (data.fatal) {
          detachVideoSlotSource(videoEl);
          try {
            videoEl.dispatchEvent(new Event("error"));
          } catch {
            /* ignore */
          }
        }
      };

      const onAbort = () => {
        if (standbyHlsMapRef.current.get(videoEl)?.hls === standbyHls) {
          detachVideoSlotSource(videoEl);
        }
      };

      const cleanupPrewarmListeners = () => {
        prewarmErrorListenerActive = false;
        try {
          standbyHls.off(Hls.Events.ERROR, onPrewarmError as never);
        } catch {
          /* ignore */
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      standbyHls.on(Hls.Events.ERROR, onPrewarmError as never);
      if (signal) {
        if (signal.aborted) {
          cleanupPrewarmListeners();
          standbyHls.destroy();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      standbyHlsMapRef.current.set(videoEl, {
        hls: standbyHls,
        url: source.url,
        episodeKey: source.episodeKey,
        throughRelay,
        cleanupPrewarmListeners,
      });

      standbyHls.attachMedia(videoEl);
      standbyHls.loadSource(throughRelay ? relayedPlaylist(source.url) : source.url);
    },
    [detachVideoSlotSource, preferRelay]
  );

  const transferAudioMasteringOnSwap = useCallback(
    async ({
      previousVideo,
      nextVideo,
      settings,
    }: import("@/lib/gaplessBinge").AudioMasteringTransferContext): Promise<boolean> => {
      const prevEl = previousVideo as unknown as HTMLVideoElement;
      const nextEl = nextVideo as unknown as HTMLVideoElement;
      const hadPrevGraph = Boolean(audioPipelineManager.get(prevEl));
      audioPipelineManager.detachMasteringChain(prevEl);
      audioPipelineManager.suspend(prevEl);

      const boost = audioBoostRef.current;
      const stable = stableVolumeRef.current;
      const mastering = settings ?? audioPrefsRef.current;
      const anyMastering = Boolean(
        mastering &&
          (mastering.dialogueClarity ||
            mastering.lateNightLimiter ||
            mastering.spatialCrossfeed ||
            (mastering as { camCleanup?: boolean }).camCleanup ||
            (mastering as { ebuR128Normalize?: boolean }).ebuR128Normalize)
      );

      if (!hadPrevGraph && boost <= 1 && !stable && !anyMastering) {
        masteringChainRef.current = null;
        audioSourceNodeRef.current = null;
        compressorNodeRef.current = null;
        gainNodeRef.current = null;
        audioCtxRef.current = null;
        return false;
      }

      if (!canAttachWebAudio(nextEl) || (!hasUserGestureRef.current && !hadPrevGraph)) {
        masteringChainRef.current = null;
        audioSourceNodeRef.current = null;
        compressorNodeRef.current = null;
        gainNodeRef.current = null;
        audioCtxRef.current = null;
        return false;
      }

      const managed = audioPipelineManager.acquire(nextEl);
      if (!managed) return false;
      audioPipelineManager.setVolumeBoost(nextEl, boost);
      audioPipelineManager.setStableVolume(nextEl, stable);

      if (anyMastering && mastering) {
        try {
          const { createAudioMasteringChain } = await import("@/lib/audioMastering");
          if (!isMountedRef.current) return false;
          audioPipelineManager.attachMasteringChain(nextEl, createAudioMasteringChain, mastering);
        } catch {
          /* non-fatal mastering transfer failure */
        }
      }

      const updated = audioPipelineManager.get(nextEl);
      audioCtxRef.current = updated?.ctx ?? managed.ctx;
      audioSourceNodeRef.current = updated?.source ?? managed.source;
      compressorNodeRef.current = updated?.stableCompressor ?? managed.stableCompressor;
      gainNodeRef.current = updated?.boostGain ?? managed.boostGain;
      masteringChainRef.current = updated?.masteringChain ?? null;
      return true;
    },
    []
  );

  /* Phase 2: Dual-<video> Gapless Binge Pre-Warm once playback crosses 80%
     (subscribed directly to clockStore so zero React renders are needed). */
  useEffect(() => {
    if (!allowStandbyDecoder || !autoNext || !nextEpisodeSpec || !slotAVideoRef.current || !slotBVideoRef.current) {
      return;
    }
    let alive = true;

    const triggerPrewarmIfReady = () => {
      if (!alive || !videoRef.current || !slotAVideoRef.current || !slotBVideoRef.current) return;
      if (gaplessPrewarmedKeyRef.current === nextEpisodeSpec.episodeKey) return;
      if (bufferingRef.current) return;
      if (!isP1Admitted()) return;
      const curTime = clockStore.getCurrentTime();
      if (!duration || duration < 30 || curTime / duration < 0.8) return;
      // Do not compete with active playback when forward buffer headroom is low
      const activeBuffered = videoRef.current.buffered;
      const bufAheadSec =
        activeBuffered && activeBuffered.length > 0
          ? resolveActiveBufferedEnd(activeBuffered, curTime) - curTime
          : 0;
      if (bufAheadSec < 10) return;

      const nextUrl = nextEpisodeSpec.url;
      const runtimeWin =
        typeof window !== "undefined" ? (window as unknown as HlsRuntimeWindowLike) : null;
      if (shouldSkipRemoteRelayPrewarm({ url: nextUrl, preferRelay, win: runtimeWin })) {
        gaplessPrewarmedKeyRef.current = nextEpisodeSpec.episodeKey;
        return;
      }
      gaplessPrewarmedKeyRef.current = nextEpisodeSpec.episodeKey;
      void import("@/lib/gaplessBinge")
        .then(({ createGaplessBingeController }) => {
          if (!alive || !slotAVideoRef.current || !slotBVideoRef.current) return;
          if (!gaplessControllerRef.current) {
            gaplessControllerRef.current = createGaplessBingeController({
              slotA: slotAVideoRef.current as unknown as import("@/lib/gaplessBinge").BingeVideoElement,
              slotB: slotBVideoRef.current as unknown as import("@/lib/gaplessBinge").BingeVideoElement,
              initialActiveSlot: activeSlotRef.current,
              container: containerRef.current,
              attachSource: attachStandbyVideoSource,
              detachSource: (video) => detachVideoSlotSource(video as unknown as HTMLVideoElement),
              getAudioMasteringSettings: () => audioPrefsRef.current,
              onTransferAudioMastering: transferAudioMasteringOnSwap,
            });
          }
          void gaplessControllerRef.current
            .prewarm({
              episodeKey: nextEpisodeSpec.episodeKey,
              url: nextUrl,
            })
            .catch(() => undefined);
        })
        .catch(() => undefined);
    };

    triggerPrewarmIfReady();
    const unsub = clockStore.subscribeTime(triggerPrewarmIfReady);

    return () => {
      alive = false;
      unsub();
    };
  }, [
    allowStandbyDecoder,
    autoNext,
    nextEpisodeSpec,
    duration,
    clockStore,
    activeSlot,
    preferRelay,
    attachStandbyVideoSource,
    detachVideoSlotSource,
    transferAudioMasteringOnSwap,
  ]);

  /* Cancel any pending standby pre-warm if nextEpisodeSpec clears or changes (e.g. manual episode, language, or source change) */
  useEffect(() => {
    const controller = gaplessControllerRef.current;
    if (!controller) return;
    const prewarmed = controller.getPrewarmedSource();
    if (!prewarmed) return;
    const matchesCurrentSpec =
      Boolean(autoNext && nextEpisodeSpec) &&
      nextEpisodeSpec!.episodeKey === prewarmed.episodeKey &&
      nextEpisodeSpec!.url === prewarmed.url;
    if (!matchesCurrentSpec) {
      gaplessPrewarmedKeyRef.current = null;
      void controller.cancelPrewarm().catch(() => undefined);
    }
  }, [autoNext, nextEpisodeSpec, lang, playlist]);

  /* Reset episode-scoped guards when transitioning episodes without remounting NativePlayer */
  const prevEpisodeKeyRef = useRef(episodeKey);
  useEffect(() => {
    if (prevEpisodeKeyRef.current === episodeKey) return;
    prevEpisodeKeyRef.current = episodeKey;
    outroNotifiedRef.current = false;
    autoSkippedRef.current.clear();
    gaplessPrewarmedKeyRef.current = null;
    const promoted = gaplessPromotedRef.current;
    if (promoted && (promoted.url === playlist || promoted.previousUrl === playlist)) {
      // Gapless swap in progress: keep controller alive with swapped activeSlot for subsequent episodes
      resumedRef.current = true;
      return;
    }
    resumedRef.current = false;
    // Manual episode switch: cancel any active standby pre-warm cleanly without disturbing active slot
    void gaplessControllerRef.current?.cancelPrewarm().catch(() => undefined);
  }, [episodeKey, playlist]);

  useEffect(() => {
    const standbyHlsMap = standbyHlsMapRef.current;
    return () => {
      gaplessControllerRef.current?.dispose();
      gaplessControllerRef.current = null;
      gaplessPrewarmedKeyRef.current = null;
      if (gaplessPromotedRef.current) {
        gaplessPromotedRef.current.cleanupPrewarmListeners?.();
        gaplessPromotedRef.current.hls?.destroy();
        gaplessPromotedRef.current = null;
      }
      for (const entry of standbyHlsMap.values()) {
        try {
          entry.cleanupPrewarmListeners();
        } catch {
          /* ignore */
        }
        try {
          entry.hls.destroy();
        } catch {
          /* ignore */
        }
      }
      standbyHlsMap.clear();
    };
  }, []);

  /* Attach HLS / progressive stream to <video> with in-place hot-swap, multi-audio, & watchdogs */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playlist || !isSafeHttps(playlist)) return;

    const pendingPromoted = gaplessPromotedRef.current;
    if (
      pendingPromoted &&
      pendingPromoted.slot === activeSlotRef.current &&
      pendingPromoted.previousUrl === playlist &&
      pendingPromoted.url !== playlist
    ) {
      // Transient render between onGaplessSwap and WatchAnime updating playlist: do not reload stale URL
      return;
    }
    let adoptedPromoted: typeof pendingPromoted = null;
    if (
      pendingPromoted &&
      pendingPromoted.slot === activeSlotRef.current &&
      pendingPromoted.url === playlist
    ) {
      adoptedPromoted = pendingPromoted;
      gaplessPromotedRef.current = null;
    } else if (pendingPromoted) {
      pendingPromoted.cleanupPrewarmListeners?.();
      if (pendingPromoted.hls && pendingPromoted.hls !== hlsRef.current) {
        try {
          pendingPromoted.hls.destroy();
        } catch {
          /* ignore */
        }
      }
      gaplessPromotedRef.current = null;
    }

    const pendingSwap = adoptedPromoted ? null : hotSwapSnapshotRef.current;
    hotSwapSnapshotRef.current = null;
    hasLoadedSourceRef.current = true;

    const nativeAndroid = isCapacitorAndroid(
      typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : null
    );
    const crossOriginApi = isCrossOriginApi();
    let disposed = false;
    let hls: HlsType | null = null;
    let directFileRetried = false;
    let usingNativePlayback = false;
    let relayWatchdogTimer: number | null = null;
    let fatalWatchdogTimer: number | null = null;
    let retryBackoffTimer: number | null = null;
    let proactiveRefreshTimer: number | null = null;
    let tokenRefreshTimer: number | null = null;
    let abrEscalationTimer: number | null = null;
    let tokenRefreshInFlight = false;
    let recoveryWatchdogActive = false;
    let recoveryBaselineTime = 0;
    let pendingRelayResumeTime: number | null = null;
    let throughRelay = preferRelay || nativeAndroid || hostNeedsRelay(playlist);
    const isLocalOrBlob = /^(?:blob:|capacitor:\/\/|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))/i.test(playlist.trim());
    if (isLocalOrBlob) throughRelay = false;
    const httpFsm = new HttpRecoveryFSM({ maxRetries: 3, maxTokenRefreshes: 2 });
    const streamAttachedAt = Date.now();
    let lastBufferedEndSec = 0;
    let baselineHlsBufferConfig: {
      maxBufferLength: number;
      maxMaxBufferLength: number;
      backBufferLength: number;
      maxBufferSize: number;
    } | null = null;
    let baselineAutoLevelCapping = -1;
    const recordedFragBytes = new WeakMap<object, number>();
    recoveryLoopGuardRef.current.reset();
    abrStepDownRef.current.reset();
    longFormAppliedRef.current = false;
    const isNewEpisode = hlsPrevEpisodeKeyRef.current !== episodeKey;
    hlsPrevEpisodeKeyRef.current = episodeKey;
    if (isNewEpisode) {
      setDuration(0);
    }
    const byteWatchdog = new ByteProgressWatchdog({
      getBufferAheadSec: () => {
        try {
          if (!video.buffered || video.buffered.length === 0) return 0;
          return Math.max(0, resolveActiveBufferedEnd(video.buffered, video.currentTime) - video.currentTime);
        } catch {
          return 0;
        }
      },
      onProgressReset: () => {
        if (disposed) return;
        // Slow-but-alive server (>= 4 KB/s): reset fatal watchdog so we never falsely kill it
        if (fatalWatchdogTimer !== null) {
          armFatalWatchdog(nativeAndroid ? 20_000 : 16_000, hasPlayedFrameRef.current);
        }
      },
      onSlowServerChange: (isSlow, bytesPerSec) => {
        if (disposed) return;
        if (isSlow) {
          const overrides = resolveSlowServerHlsOverrides(true);
          let deferServerSwitch = false;
          if (overrides && hls) {
            const base = baselineHlsBufferConfig;
            hls.config.maxBufferLength = base
              ? Math.min(base.maxBufferLength, overrides.maxBufferLength)
              : overrides.maxBufferLength;
            hls.config.maxMaxBufferLength = base
              ? Math.min(base.maxMaxBufferLength, overrides.maxMaxBufferLength)
              : overrides.maxMaxBufferLength;
            hls.config.backBufferLength = base
              ? Math.min(base.backBufferLength, overrides.backBufferLength)
              : overrides.backBufferLength;
            hls.config.maxBufferSize = base
              ? Math.min(base.maxBufferSize, overrides.maxBufferSize)
              : overrides.maxBufferSize;
            if (hls.levels?.length > 1) {
              const abrLevels = hls.levels.map((lvl, idx) => ({
                index: idx,
                height: lvl.height || 0,
                bitrate: lvl.bitrate ?? 0,
              }));
              const activeLevelIdx = hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel;
              const step = abrStepDownRef.current.tryStepDown({
                levels: abrLevels,
                currentLevelIndex: activeLevelIdx,
                currentCapIndex: hls.autoLevelCapping,
                isAutoMode: selectedLevelRef.current === -1,
              });
              deferServerSwitch = step.shouldDeferServerSwitch;
              if (step.steppedDown && step.targetLevel) {
                hls.autoLevelCapping = step.targetLevel.index;
                hls.nextLevel = step.targetLevel.index;
                if (step.targetLevel.height > 0) {
                  flashBadge(`Auto → ${step.targetLevel.height}p`, "center");
                }
              }
            }
          }
          if (!deferServerSwitch) {
            if (abrEscalationTimer) {
              window.clearTimeout(abrEscalationTimer);
              abrEscalationTimer = null;
            }
            onServerDegradedRef.current?.(bytesPerSec);
          } else {
            if (abrEscalationTimer) window.clearTimeout(abrEscalationTimer);
            abrEscalationTimer = window.setTimeout(() => {
              abrEscalationTimer = null;
              if (!disposed) {
                onServerDegradedRef.current?.(bytesPerSec);
              }
            }, 8_000);
          }
        } else if (hls && baselineHlsBufferConfig) {
          if (abrEscalationTimer) {
            window.clearTimeout(abrEscalationTimer);
            abrEscalationTimer = null;
          }
          hls.config.maxBufferLength = baselineHlsBufferConfig.maxBufferLength;
          hls.config.maxMaxBufferLength = baselineHlsBufferConfig.maxMaxBufferLength;
          hls.config.backBufferLength = baselineHlsBufferConfig.backBufferLength;
          hls.config.maxBufferSize = baselineHlsBufferConfig.maxBufferSize;
          if (selectedLevelRef.current === -1 && abrStepDownRef.current.canRestoreCap()) {
            hls.autoLevelCapping = baselineAutoLevelCapping;
          }
        }
      },
    });
    byteWatchdogRef.current = byteWatchdog;
    fatalFiredRef.current = false;
    let swapTimeRestored = false;
    let detachNativeAudioListeners: (() => void) | null = null;
    const applyRemoteRelayBufferCaps = () => {
      const runtimeWin =
        typeof window !== "undefined" ? (window as unknown as HlsRuntimeWindowLike) : null;
      if (!hls || !isRemoteWebRelay({ throughRelay: true, win: runtimeWin })) return;
      hls.config.maxBufferLength = Math.min(
        hls.config.maxBufferLength,
        REMOTE_RELAY_HLS_BUFFER_CAPS.maxBufferLength
      );
      hls.config.maxMaxBufferLength = Math.min(
        hls.config.maxMaxBufferLength,
        REMOTE_RELAY_HLS_BUFFER_CAPS.maxMaxBufferLength
      );
      hls.config.backBufferLength = Math.min(
        hls.config.backBufferLength,
        REMOTE_RELAY_HLS_BUFFER_CAPS.backBufferLength
      );
      hls.config.maxBufferSize = Math.min(
        hls.config.maxBufferSize,
        REMOTE_RELAY_HLS_BUFFER_CAPS.maxBufferSize
      );
      if (baselineHlsBufferConfig) {
        baselineHlsBufferConfig = {
          maxBufferLength: Math.min(
            baselineHlsBufferConfig.maxBufferLength,
            REMOTE_RELAY_HLS_BUFFER_CAPS.maxBufferLength
          ),
          maxMaxBufferLength: Math.min(
            baselineHlsBufferConfig.maxMaxBufferLength,
            REMOTE_RELAY_HLS_BUFFER_CAPS.maxMaxBufferLength
          ),
          backBufferLength: Math.min(
            baselineHlsBufferConfig.backBufferLength,
            REMOTE_RELAY_HLS_BUFFER_CAPS.backBufferLength
          ),
          maxBufferSize: Math.min(
            baselineHlsBufferConfig.maxBufferSize,
            REMOTE_RELAY_HLS_BUFFER_CAPS.maxBufferSize
          ),
        };
      }
    };
    const syncRelayTelemetry = (nextThroughRelay: boolean) => {
      throughRelay = nextThroughRelay;
      hlsTelemetryRef.current.throughRelay = nextThroughRelay;
      if (nextThroughRelay) applyRemoteRelayBufferCaps();
    };
    hlsTelemetryRef.current = {
      throughRelay,
      lastFragLoadMs: null,
      lastFragTtfbMs: null,
      isProgressive: isProgressiveVideoUrl(playlist),
    };
    if (adoptedPromoted) {
      resumedRef.current = true;
      hasPlayedFrameRef.current = true;
      setHasFirstFrame(true);
      setBuffering(false);
      clockStore.setCurrentTime(video.currentTime || 0);
      if (Number.isFinite(video.duration) && video.duration > 0) {
        setDuration(video.duration);
      }
    } else {
      resumedRef.current = false;
      hasPlayedFrameRef.current = false;
      const savedResumeSec =
        playbackPrefsRef.current.resumePosition && episodeKey ? getResumeTime(episodeKey) : 0;
      const precomputedStartPos = resolveInitialStartPosition({
        pendingSwapTime: pendingSwap?.currentTime,
        initialTime: initialTimeRef.current,
        savedResumeTime: savedResumeSec,
        resumePositionEnabled: playbackPrefsRef.current.resumePosition,
        alreadyResumed: false,
      });
      activeStartPositionRef.current = precomputedStartPos > 0 ? precomputedStartPos : null;
      if (precomputedStartPos > 0) {
        clockStore.setCurrentTime(precomputedStartPos);
      } else {
        clockStore.reset();
      }
      if (!pendingSwap) {
        setHasFirstFrame(false);
      }
      setBuffering(true);
    }
    ambientTaintedRef.current = false;
    autoSkippedRef.current.clear();
    outroNotifiedRef.current = false;
    clearAmbientGlowElement(ambientGlowRef?.current ?? null);
    setMutedByPolicy(false);
    const cachedMaster = getCachedMasterManifest(playlist);
    if (!adoptedPromoted && cachedMaster?.duration && cachedMaster.duration > 1) {
      setDuration(cachedMaster.duration);
    }
    const earlyLevels = cachedMaster?.variants?.length ? variantsToPlayerLevels(cachedMaster.variants) : [];
    setLevels(earlyLevels);
    setSelectedLevel(-1);
    setActiveHeight(null);
    pendingQualityHeightRef.current = null;
    setAudioTracks([]);
    setActiveAudioTrack(-1);

    const clearRecoveryWatchdog = () => {
      recoveryWatchdogActive = false;
      if (fatalWatchdogTimer) {
        window.clearTimeout(fatalWatchdogTimer);
        fatalWatchdogTimer = null;
      }
    };

    const clearWatchdogs = () => {
      if (relayWatchdogTimer) {
        window.clearTimeout(relayWatchdogTimer);
        relayWatchdogTimer = null;
      }
      clearRecoveryWatchdog();
      if (retryBackoffTimer) {
        window.clearTimeout(retryBackoffTimer);
        retryBackoffTimer = null;
      }
      if (abrEscalationTimer) {
        window.clearTimeout(abrEscalationTimer);
        abrEscalationTimer = null;
      }
      if (tokenRefreshTimer) {
        window.clearTimeout(tokenRefreshTimer);
        tokenRefreshTimer = null;
      }
    };
    clearWatchdogsRef.current = clearWatchdogs;

    // Proactive signed-URL refresh at 80% TTL when expiry is parseable from JWT/query params
    if (onRefreshStreamUrlRef.current && !isLocalOrBlob) {
      const refreshDelayMs = computeProactiveRefreshDelayMs(playlist, streamAttachedAt);
      if (refreshDelayMs !== null) {
        proactiveRefreshTimer = window.setTimeout(() => {
          proactiveRefreshTimer = null;
          if (!disposed) onRefreshStreamUrlRef.current?.();
        }, refreshDelayMs);
      }
    }

    const armFatalWatchdog = (timeoutMs: number, allowAfterFirstFrame = false) => {
      if (fatalWatchdogTimer) window.clearTimeout(fatalWatchdogTimer);
      const isRecovery = allowAfterFirstFrame && hasPlayedFrameRef.current;
      recoveryWatchdogActive = isRecovery;
      if (isRecovery) {
        recoveryBaselineTime = pendingRelayResumeTime ?? video.currentTime;
      }
      fatalWatchdogTimer = window.setTimeout(() => {
        fatalWatchdogTimer = null;
        if (disposed) return;
        if (isRecovery) {
          if (!recoveryWatchdogActive) return;
          recoveryWatchdogActive = false;
          emitFatal(video.currentTime || pendingRelayResumeTime || initialTime);
          return;
        }
        if (hasPlayedFrameRef.current) return;
        if (video.readyState < 2) {
          emitFatal(video.currentTime || pendingRelayResumeTime || initialTime);
        }
      }, timeoutMs);
    };

    const tryAutoplay = () => {
      if (disposed || !video) return;
      void video.play().catch(() => {
        if (disposed || !video) return;
        // Browser autoplay policy blocked unmuted playback: start muted immediately
        // so the viewer sees moving anime instead of a black paused screen.
        video.muted = true;
        setMuted(true);
        setMutedByPolicy(true);
        void video.play().catch(() => {
          if (!disposed) setBuffering(false);
        });
      });
    };

    const applyInitialSettings = () => {
      if (disposed || !video) return;
      if (pendingSwap) {
        const restored = resolveHotSwapRestore(
          pendingSwap,
          Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
        );
        video.playbackRate = restored.playbackRate;
        setSpeed(restored.playbackRate);
        if (!swapTimeRestored && video.readyState >= 1) {
          swapTimeRestored = true;
          if (restored.currentTime > 0 && Math.abs(video.currentTime - restored.currentTime) > 0.25) {
            video.currentTime = restored.currentTime;
            clockStore.setCurrentTime(restored.currentTime);
          }
        }
        if (!restored.shouldAutoplay) {
          video.pause();
          setPlaying(false);
          setBuffering(false);
        }
        resumedRef.current = true;
        return;
      }
      const prefs = playbackPrefsRef.current;
      video.playbackRate = effectiveSpeedRef.current;
      setSpeed(effectiveSpeedRef.current);
      if (pendingRelayResumeTime !== null) {
        const target = pendingRelayResumeTime;
        pendingRelayResumeTime = null;
        resumedRef.current = true;
        if (target > 0.5 && (!Number.isFinite(video.duration) || target < video.duration - 2)) {
          video.currentTime = target;
          clockStore.setCurrentTime(target);
          recoveryBaselineTime = target;
        }
        return;
      }
      if (!resumedRef.current) {
        resumedRef.current = true;
        const startAt = initialTimeRef.current;
        if (startAt > 1 && (!Number.isFinite(video.duration) || startAt < video.duration - 5)) {
          if (Math.abs(video.currentTime - startAt) > 1.5) {
            video.currentTime = startAt;
          }
          clockStore.setCurrentTime(startAt);
          if (startAt >= 5) {
            flashBadge(`Continued ${formatClock(startAt)}`, "center");
          }
          return;
        }
        if (prefs.resumePosition && episodeKey) {
          const saved = getResumeTime(episodeKey);
          if (saved > 5 && (!Number.isFinite(video.duration) || saved < video.duration - 25)) {
            if (Math.abs(video.currentTime - saved) > 1.5) {
              video.currentTime = saved;
            }
            clockStore.setCurrentTime(saved);
            flashBadge(`Resumed ${formatClock(saved)}`, "center");
          }
        }
      }
    };

    const bindNativeAudioTracks = () => {
      const nativeTracks = (
        video as HTMLVideoElement & { audioTracks?: NativeAudioTrackListLike }
      ).audioTracks;
      if (!nativeTracks) return;
      const syncNativeAudio = () => {
        if (disposed) return;
        const normalized = normalizeNativeAudioTracks(nativeTracks);
        setAudioTracks(normalized.tracks);
        setActiveAudioTrack(normalized.activeIndex);
      };
      syncNativeAudio();
      nativeTracks.addEventListener?.("addtrack", syncNativeAudio);
      nativeTracks.addEventListener?.("removetrack", syncNativeAudio);
      nativeTracks.addEventListener?.("change", syncNativeAudio);
      detachNativeAudioListeners = () => {
        nativeTracks.removeEventListener?.("addtrack", syncNativeAudio);
        nativeTracks.removeEventListener?.("removetrack", syncNativeAudio);
        nativeTracks.removeEventListener?.("change", syncNativeAudio);
      };
    };

    const onFirstFrame = () => {
      hasPlayedFrameRef.current = true;
      activeStartPositionRef.current = null;
      setHasFirstFrame(true);
      clearWatchdogs();
      setBuffering(false);
    };

    const onRecoveryTimeUpdate = () => {
      if (disposed || !recoveryWatchdogActive) return;
      if (Math.abs(video.currentTime - recoveryBaselineTime) > 0.15) {
        clearRecoveryWatchdog();
      }
    };

    const onLoadedMeta = () => {
      applyInitialSettings();
      if (!hls) {
        const nativeTracks = (
          video as HTMLVideoElement & { audioTracks?: NativeAudioTrackListLike }
        ).audioTracks;
        if (nativeTracks) {
          const normalized = normalizeNativeAudioTracks(nativeTracks);
          setAudioTracks(normalized.tracks);
          setActiveAudioTrack(normalized.activeIndex);
        }
      }
    };
    const onVideoError = () => {
      if (disposed || hls) return;
      const currentSource = video.currentSrc || video.src;
      const isDirectSource =
        !throughRelay &&
        (currentSource === playlist ||
          video.getAttribute("src") === playlist ||
          !currentSource.includes("/api/media"));
      if (!directFileRetried && isDirectSource) {
        directFileRetried = true;
        syncRelayTelemetry(true);
        markHostNeedsRelay(playlist);
        if (video.currentTime > 0.5) {
          pendingRelayResumeTime = video.currentTime;
        }
        armFatalWatchdog(nativeAndroid ? 16_000 : 12_000, true);
        video.src = resolveNativeVideoSource(playlist, true);
        video.load();
        if (!pendingSwap || !pendingSwap.paused) {
          tryAutoplay();
        }
        return;
      }
      emitFatal(video.currentTime || pendingRelayResumeTime || initialTimeRef.current);
    };

    const onNativeProgress = () => {
      if (disposed || hls) return;
      try {
        if (video.buffered && video.buffered.length > 0) {
          const end = resolveActiveBufferedEnd(video.buffered, video.currentTime);
          const deltaSec = end - lastBufferedEndSec;
          if (deltaSec > 0.05) {
            lastBufferedEndSec = end;
            // Conservative bitrate estimate (~250 KB/s) for progressive buffered advance
            byteWatchdog.recordBytes(Math.round(deltaSec * 250_000));
          }
        }
      } catch {
        /* ignore buffered range read errors */
      }
    };

    video.addEventListener("loadedmetadata", onLoadedMeta);
    video.addEventListener("loadeddata", onFirstFrame);
    video.addEventListener("playing", onFirstFrame);
    video.addEventListener("timeupdate", onRecoveryTimeUpdate);
    video.addEventListener("progress", onNativeProgress);
    video.addEventListener("error", onVideoError);

    const start = async () => {
      if (adoptedPromoted) {
        syncRelayTelemetry(adoptedPromoted.throughRelay);
        if (!adoptedPromoted.hls) {
          // Promoted Safari native HLS or progressive stream already playing on active slot
          usingNativePlayback = true;
          bindNativeAudioTracks();
          return;
        }
        adoptedPromoted.cleanupPrewarmListeners?.();
        const module = await preloadHlsEngine();
        const Hls = module.default;
        if (disposed) return;

        hls = adoptedPromoted.hls;
        hlsRef.current = hls;
        const runtimeWin =
          typeof window !== "undefined" ? (window as unknown as HlsRuntimeWindowLike) : null;
        // Restore full active-playback buffer config now that standby slot is promoted to foreground
        const activeCfg = buildHlsConfig({
          win: runtimeWin,
          startRelayed: throughRelay,
          expectedDurationSec:
            cachedMaster?.duration ?? (durationRef.current > 1 ? durationRef.current : null),
        });
        if (typeof activeCfg.maxBufferLength === "number") {
          hls.config.maxBufferLength = activeCfg.maxBufferLength;
        }
        if (typeof activeCfg.maxMaxBufferLength === "number") {
          hls.config.maxMaxBufferLength = activeCfg.maxMaxBufferLength;
        }
        if (typeof activeCfg.backBufferLength === "number") {
          hls.config.backBufferLength = activeCfg.backBufferLength;
        }
        if (typeof activeCfg.maxBufferSize === "number") {
          hls.config.maxBufferSize = activeCfg.maxBufferSize;
        }
        baselineHlsBufferConfig = {
          maxBufferLength: hls.config.maxBufferLength,
          maxMaxBufferLength: hls.config.maxMaxBufferLength,
          backBufferLength: hls.config.backBufferLength,
          maxBufferSize: hls.config.maxBufferSize,
        };

        let mediaRecoveries = 0;
        let quotaRecoveries = 0;
        let lastRecoveryAt = 0;
        let relayNetworkRetries = 0;
        let consecutiveNonFatalFragErrors = 0;

        const syncHlsAudioTracks = () => {
          if (disposed || !hls) return;
          const normalized = normalizeHlsAudioTracks(hls.audioTracks);
          setAudioTracks(normalized);
          setActiveAudioTrack(typeof hls.audioTrack === "number" ? hls.audioTrack : -1);
        };

        const syncPromotedLevels = () => {
          if (disposed || !hls) return;
          const rawLevels = hls.levels ?? [];
          const dedup = new Map<number, QualityLevelOption>();
          rawLevels.forEach((lvl, idx) => {
            const height = lvl.height || 0;
            if (!height) return;
            const prev = dedup.get(height);
            if (!prev || (lvl.bitrate ?? 0) > prev.bitrate) {
              dedup.set(height, {
                index: idx,
                height,
                bitrate: lvl.bitrate ?? 0,
                label: `${height}p`,
              });
            }
          });
          const sorted = [...dedup.values()].sort((a, b) => b.height - a.height);
          setLevels(sorted);
          syncHlsAudioTracks();
          const autoCap = resolveAutoLevelCapping(sorted, runtimeWin, governorMaxHeightRef.current);
          const match = resolvePreferredQualityLevel(sorted, playbackPrefsRef.current.preferredQuality);
          if (match) {
            baselineAutoLevelCapping = -1;
            hls.autoLevelCapping = -1;
            hls.currentLevel = match.index;
            setSelectedLevel(match.index);
            setActiveHeight(match.height);
          } else {
            baselineAutoLevelCapping = autoCap;
            hls.autoLevelCapping = autoCap;
            const curLvl = hls.levels?.[hls.currentLevel];
            if (curLvl?.height) setActiveHeight(curLvl.height);
          }
        };

        syncPromotedLevels();
        hls.on(Hls.Events.MANIFEST_PARSED, syncPromotedLevels);
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, syncHlsAudioTracks);
        hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => {
          if (disposed || !hls) return;
          setActiveAudioTrack(typeof data?.id === "number" ? data.id : hls.audioTrack);
        });
        hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          if (disposed || !hls) return;
          const level = hls.levels?.[data.level];
          if (level?.height) setActiveHeight(level.height);
        });
        hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
          consecutiveNonFatalFragErrors = 0;
          relayNetworkRetries = 0;
          httpFsm.recordSuccess();
          if (lastRecoveryAt > 0 && Date.now() - lastRecoveryAt >= 30_000) {
            mediaRecoveries = 0;
            quotaRecoveries = 0;
            lastRecoveryAt = 0;
          }
          const fragLoadedBytes =
            typeof data?.frag?.stats?.loaded === "number" && Number.isFinite(data.frag.stats.loaded)
              ? data.frag.stats.loaded
              : 0;
          const fragObj = data?.frag as object | undefined;
          const alreadyRecorded = fragObj ? (recordedFragBytes.get(fragObj) ?? 0) : 0;
          const remainingBytes = Math.max(0, fragLoadedBytes - alreadyRecorded);
          if (remainingBytes > 0) {
            if (fragObj) recordedFragBytes.set(fragObj, alreadyRecorded + remainingBytes);
            byteWatchdog.recordBytes(remainingBytes);
          }
          if (!disposed) clearRecoveryWatchdog();
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (disposed || !hls) return;
          const errObj = (data as { err?: { name?: string; message?: string } }).err;
          const isQuotaError =
            data.details === "bufferFullError" ||
            errObj?.name === "QuotaExceededError" ||
            /QuotaExceededError/i.test(String(errObj?.message ?? ""));
          if (isQuotaError) {
            if (quotaRecoveries >= 2) {
              if (data.fatal) {
                emitFatal(video.currentTime || pendingRelayResumeTime || initialTimeRef.current);
              }
              return;
            }
            quotaRecoveries += 1;
            lastRecoveryAt = Date.now();
            hls.config.backBufferLength = 2;
            hls.config.maxBufferLength = Math.min(hls.config.maxBufferLength ?? 15, 8);
            hls.config.maxMaxBufferLength = Math.min(hls.config.maxMaxBufferLength ?? 25, 14);
            if (hls.levels?.length > 1 && hls.currentLevel > 0) {
              hls.autoLevelCapping = Math.max(0, hls.currentLevel - 1);
            }
            const trimEnd = Math.max(0, (Number.isFinite(video.currentTime) ? video.currentTime : 0) - 2);
            try {
              if (trimEnd > 0.5) {
                hls.trigger(Hls.Events.BUFFER_FLUSHING, {
                  startOffset: 0,
                  endOffset: trimEnd,
                  type: null,
                });
              }
            } catch {
              /* ignore flush errors */
            }
            if (data.fatal) {
              try {
                hls.recoverMediaError();
              } catch {
                /* ignore */
              }
            }
            return;
          }
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            const statusCode =
              typeof data.response?.code === "number" && data.response.code > 0
                ? data.response.code
                : undefined;
            const retryAfterHeader = extractRetryAfterHeader(data.networkDetails);
            const retryAfterMs = retryAfterHeader ? parseRetryAfterMs(retryAfterHeader) : null;
            if (
              data.fatal &&
              (statusCode === 401 || statusCode === 403 || statusCode === 410) &&
              throughRelay &&
              !tokenRefreshInFlight
            ) {
              const refreshFn = onRefreshStreamUrlRef.current;
              const fsmAction = httpFsm.onError({
                statusCode,
                retryAfterMs,
                throughRelay,
                canRefreshToken: Boolean(refreshFn),
              });
              if (fsmAction.type === "refresh-token" && refreshFn) {
                tokenRefreshInFlight = true;
                if (tokenRefreshTimer) window.clearTimeout(tokenRefreshTimer);
                const fallbackAt = video.currentTime || pendingRelayResumeTime || initialTimeRef.current;
                tokenRefreshTimer = window.setTimeout(() => {
                  tokenRefreshTimer = null;
                  tokenRefreshInFlight = false;
                  if (!disposed) emitFatal(fallbackAt, { statusCode });
                }, 8_000);
                void Promise.resolve(refreshFn())
                  .then((refreshed) => {
                    tokenRefreshInFlight = false;
                    if (disposed) return;
                    if (refreshed === false) {
                      if (tokenRefreshTimer) {
                        window.clearTimeout(tokenRefreshTimer);
                        tokenRefreshTimer = null;
                      }
                      emitFatal(fallbackAt, { statusCode });
                    }
                  })
                  .catch(() => {
                    tokenRefreshInFlight = false;
                    if (disposed) return;
                    if (tokenRefreshTimer) {
                      window.clearTimeout(tokenRefreshTimer);
                      tokenRefreshTimer = null;
                    }
                    emitFatal(fallbackAt, { statusCode });
                  });
                return;
              }
            }
            const decision = classifyHlsNetworkError({
              fatal: Boolean(data.fatal),
              details: data.details,
              statusCode,
              retryAfterMs,
              throughRelay,
              relayRetries: relayNetworkRetries,
              consecutiveNonFatal: consecutiveNonFatalFragErrors,
            });
            if (decision.action === "ignore") return;
            if (decision.action === "track-non-fatal") {
              consecutiveNonFatalFragErrors = decision.nextConsecutiveNonFatal;
              return;
            }
            if (decision.action === "switch-relay") {
              syncRelayTelemetry(true);
              consecutiveNonFatalFragErrors = 0;
              markHostNeedsRelay(playlist);
              if (video.currentTime > 0.5) pendingRelayResumeTime = video.currentTime;
              armFatalWatchdog(nativeAndroid ? 16_000 : 12_000, true);
              hls.loadSource(relayedPlaylist(playlist));
              return;
            }
            if (decision.action === "retry-with-backoff") {
              relayNetworkRetries = decision.nextRelayRetries;
              if (retryBackoffTimer) window.clearTimeout(retryBackoffTimer);
              armFatalWatchdog(decision.delayMs + (nativeAndroid ? 14_000 : 10_000), true);
              retryBackoffTimer = window.setTimeout(() => {
                retryBackoffTimer = null;
                if (disposed || !hls) return;
                hls.startLoad();
              }, decision.delayMs);
              return;
            }
            emitFatal(video.currentTime || pendingRelayResumeTime || initialTimeRef.current, decision.info);
            return;
          }
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            if (mediaRecoveries === 0) {
              mediaRecoveries += 1;
              lastRecoveryAt = Date.now();
              hls.recoverMediaError();
              return;
            }
            if (mediaRecoveries === 1) {
              mediaRecoveries += 1;
              lastRecoveryAt = Date.now();
              hls.swapAudioCodec();
              hls.recoverMediaError();
              return;
            }
          }
          emitFatal(video.currentTime || pendingRelayResumeTime || initialTimeRef.current);
        });
        return;
      }

      const startRelayed = throughRelay;

      // Startup watchdogs: arm before progressive / iOS Safari / hls.js branches so no path hangs forever.
      if (!startRelayed) {
        relayWatchdogTimer = window.setTimeout(() => {
          if (disposed || hasPlayedFrameRef.current || throughRelay) return;
          syncRelayTelemetry(true);
          markHostNeedsRelay(playlist);
          armFatalWatchdog(nativeAndroid ? 16_000 : 12_000);
          if (hls) {
            hls.loadSource(relayedPlaylist(playlist));
          } else if (usingNativePlayback) {
            directFileRetried = true;
            video.src = resolveNativeVideoSource(playlist, true);
            video.load();
            tryAutoplay();
          }
        }, 3_200);
      }

      armFatalWatchdog(nativeAndroid ? 18_000 : 14_000);

      // Only explicit progressive video files (.mp4/.webm/.m4v) bypass hls.js.
      // Extensionless anime playlists (MegaVid /uwu/..., Kuroko /p/...) MUST use hls.js!
      if (isProgressiveVideoUrl(playlist)) {
        usingNativePlayback = true;
        bindNativeAudioTracks();
        video.src = resolveNativeVideoSource(playlist, startRelayed);
        if (!pendingSwap || !pendingSwap.paused) {
          tryAutoplay();
        } else {
          video.pause();
          setPlaying(false);
          setBuffering(false);
        }
        return;
      }

      const module = await preloadHlsEngine();
      const Hls = module.default;
      if (disposed) return;

      if (!Hls.isSupported()) {
        usingNativePlayback = true;
        bindNativeAudioTracks();
        video.src = resolveNativeVideoSource(playlist, throughRelay);
        if (!pendingSwap || !pendingSwap.paused) {
          tryAutoplay();
        } else {
          video.pause();
          setPlaying(false);
          setBuffering(false);
        }
        return;
      }

      const normalizeRelayUrl = (rawUrl: string, asPlaylist: boolean): string => {
        let next = rawUrl;
        if (crossOriginApi && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/api\/media/i.test(next)) {
          try {
            const parsed = new URL(next);
            next = apiUrl(`${parsed.pathname}${parsed.search}`);
          } catch {
            // keep original URL
          }
        } else if (next.startsWith("/api/media")) {
          next = apiUrl(next);
        }
        if (asPlaylist && next.includes("/api/media?u=") && !next.includes("pl=1")) {
          next = next.replace("/api/media?u=", "/api/media?pl=1&u=");
        }
        return next;
      };

      const BaseLoader = Hls.DefaultConfig.loader;
      class RelayedPlaylistLoader extends BaseLoader {
        override load(
          context: Parameters<InstanceType<typeof BaseLoader>["load"]>[0],
          config: Parameters<InstanceType<typeof BaseLoader>["load"]>[1],
          callbacks: Parameters<InstanceType<typeof BaseLoader>["load"]>[2]
        ) {
          if (typeof context?.url === "string") {
            context.url = normalizeRelayUrl(context.url, true);
          }
          const origOnSuccess = callbacks?.onSuccess;
          const wrappedCallbacks: typeof callbacks = origOnSuccess
            ? {
                ...callbacks,
                onSuccess: (response, stats, ctx, networkDetails) => {
                  if (typeof response?.data === "string" && response.data.includes("#EXT-X-STREAM-INF")) {
                    const extracted = extractMasterVariants(response.data, playlist);
                    if (extracted.length > 0) {
                      setCachedMasterManifest(playlist, extracted);
                      if (!disposed) {
                        const early = variantsToPlayerLevels(extracted);
                        if (early.length > 0) {
                          setLevels((prev) => (prev.length === 0 ? early : prev));
                        }
                      }
                    }
                  }
                  origOnSuccess(response, stats, ctx, networkDetails);
                },
              }
            : callbacks;
          super.load(context, config, wrappedCallbacks);
        }
      }

      void warmOpfsPreCacheManager();

      class RelayedFragLoader extends BaseLoader {
        private aborted = false;
        private destroyed = false;
        private finishActiveTransfer: (() => void) | null = null;

        override abort() {
          this.aborted = true;
          this.finishActiveTransfer?.();
          this.finishActiveTransfer = null;
          super.abort();
        }

        override destroy() {
          this.destroyed = true;
          this.aborted = true;
          this.finishActiveTransfer?.();
          this.finishActiveTransfer = null;
          super.destroy();
        }

        override load(
          context: Parameters<InstanceType<typeof BaseLoader>["load"]>[0],
          config: Parameters<InstanceType<typeof BaseLoader>["load"]>[1],
          callbacks: Parameters<InstanceType<typeof BaseLoader>["load"]>[2]
        ) {
          this.aborted = false;
          const rawUrl = typeof context?.url === "string" ? context.url : "";
          if (rawUrl) {
            context.url = normalizeRelayUrl(rawUrl, false);
          }
          const normalizedUrl = typeof context?.url === "string" ? context.url : "";
          const fragKey = (context as { frag?: object } | undefined)?.frag;

          const deliverCachedBytes = (buffer: ArrayBuffer) => {
            if (disposed || this.aborted || this.destroyed) return;
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            const len = buffer.byteLength;
            if (fragKey) {
              recordedFragBytes.set(fragKey, len);
            }
            byteWatchdog.recordBytes(len);
            const stats = {
              aborted: false,
              loaded: len,
              total: len,
              chunkCount: 1,
              bwEstimate: 0,
              retry: 0,
              loading: { start: now, first: now, end: now },
              parsing: { start: 0, end: 0 },
              buffering: { start: 0, first: 0, end: 0 },
            } as unknown as Parameters<NonNullable<typeof callbacks>["onSuccess"]>[1];
            callbacks?.onSuccess({ url: normalizedUrl || rawUrl, data: buffer }, stats, context, null);
          };

          // L1 16 MiB RAM ring fast-path — deliver asynchronously so hls.js finishes wiring context/stats first
          const sharedOpfsCache = cachedOpfsManager;
          const l1Hit =
            (sharedOpfsCache && rawUrl ? sharedOpfsCache.getCachedSegmentSync(rawUrl) : null) ??
            (sharedOpfsCache && normalizedUrl && normalizedUrl !== rawUrl
              ? sharedOpfsCache.getCachedSegmentSync(normalizedUrl)
              : null);
          if (l1Hit && l1Hit.data.byteLength > 0) {
            void Promise.resolve().then(() => {
              deliverCachedBytes(l1Hit.data);
            });
            return;
          }

          let prevLoaded = 0;
          let transferEnded = false;
          const endTransfer = () => {
            if (transferEnded) return;
            transferEnded = true;
            this.finishActiveTransfer = null;
            byteWatchdog.endTransfer();
          };
          const startNetworkLoad = () => {
            if (disposed || this.aborted || this.destroyed) return;
            byteWatchdog.beginTransfer();
            this.finishActiveTransfer = endTransfer;
            super.load(context, config, wrappedCallbacks);
          };

          const origOnProgress = callbacks?.onProgress;
          const origOnSuccess = callbacks?.onSuccess;
          const origOnError = callbacks?.onError;
          const origOnTimeout = callbacks?.onTimeout;
          const origOnAbort = callbacks?.onAbort;
          const wrappedCallbacks: typeof callbacks = {
            ...callbacks,
            onProgress: (stats, ctx, data, networkDetails) => {
              const loaded =
                typeof stats?.loaded === "number" && Number.isFinite(stats.loaded)
                  ? stats.loaded
                  : 0;
              const delta = loaded - prevLoaded;
              if (delta > 0) {
                prevLoaded = loaded;
                if (fragKey) {
                  recordedFragBytes.set(fragKey, prevLoaded);
                }
                byteWatchdog.recordBytes(delta);
              }
              origOnProgress?.(stats, ctx, data, networkDetails);
            },
            onSuccess: (response, stats, ctx, networkDetails) => {
              endTransfer();
              origOnSuccess?.(response, stats, ctx, networkDetails);
            },
            onError: (error, ctx, networkDetails, stats) => {
              endTransfer();
              origOnError?.(error, ctx, networkDetails, stats);
            },
            onTimeout: (stats, ctx, networkDetails) => {
              endTransfer();
              origOnTimeout?.(stats, ctx, networkDetails);
            },
            onAbort: (stats, ctx, networkDetails) => {
              endTransfer();
              origOnAbort?.(stats, ctx, networkDetails);
            },
          };

          // L2 Worker SyncAccessHandle OPFS / IDB cache hit check before network fetch
          const cacheKey =
            sharedOpfsCache && rawUrl && sharedOpfsCache.hasCachedSegment(rawUrl)
              ? rawUrl
              : sharedOpfsCache && normalizedUrl && sharedOpfsCache.hasCachedSegment(normalizedUrl)
                ? normalizedUrl
                : null;
          if (sharedOpfsCache && cacheKey) {
            void sharedOpfsCache
              .getCachedSegment(cacheKey)
              .then((cached) => {
                if (disposed || this.aborted || this.destroyed) return;
                if (cached && cached.data.byteLength > 0) {
                  deliverCachedBytes(cached.data);
                } else {
                  startNetworkLoad();
                }
              })
              .catch(() => {
                startNetworkLoad();
              });
            return;
          }

          startNetworkLoad();
        }
      }

      const runtimeWin =
        typeof window !== "undefined" ? (window as unknown as HlsRuntimeWindowLike) : null;
      const savedResumeForHls =
        playbackPrefsRef.current.resumePosition && episodeKey ? getResumeTime(episodeKey) : 0;
      const initialStartPosition = resolveInitialStartPosition({
        pendingSwapTime: pendingSwap?.currentTime,
        initialTime: initialTimeRef.current,
        savedResumeTime: savedResumeForHls,
        resumePositionEnabled: playbackPrefsRef.current.resumePosition,
        alreadyResumed: resumedRef.current,
      });
      activeStartPositionRef.current = initialStartPosition > 0 ? initialStartPosition : null;
      const preSeededPreferredLevel =
        earlyLevels.length > 0
          ? resolvePreferredQualityLevel(earlyLevels, playbackPrefsRef.current.preferredQuality)
          : null;
      hls = new Hls({
        ...buildHlsConfig({
          win: runtimeWin,
          startRelayed: throughRelay,
          expectedDurationSec:
            cachedMaster?.duration ?? (durationRef.current > 1 ? durationRef.current : null),
        }),
        startLevel: preSeededPreferredLevel ? preSeededPreferredLevel.index : -1,
        startPosition: initialStartPosition,
        pLoader: RelayedPlaylistLoader as unknown as NonNullable<typeof Hls.DefaultConfig.pLoader>,
        fLoader: RelayedFragLoader as unknown as NonNullable<typeof Hls.DefaultConfig.fLoader>,
        xhrSetup: (xhr) => {
          xhr.withCredentials = false;
        },
      });
      baselineHlsBufferConfig = {
        maxBufferLength: hls.config.maxBufferLength,
        maxMaxBufferLength: hls.config.maxMaxBufferLength,
        backBufferLength: hls.config.backBufferLength,
        maxBufferSize: hls.config.maxBufferSize,
      };

      let mediaRecoveries = 0;
      let quotaRecoveries = 0;
      let lastRecoveryAt = 0;
      let relayNetworkRetries = 0;
      let consecutiveNonFatalFragErrors = 0;

      const syncHlsAudioTracks = () => {
        if (disposed || !hls) return;
        const normalized = normalizeHlsAudioTracks(hls.audioTracks);
        setAudioTracks(normalized);
        setActiveAudioTrack(typeof hls.audioTrack === "number" ? hls.audioTrack : -1);
      };
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (disposed || !hls) return;
        // Stream manifest parsed — give mobile networks fresh headroom to fetch first segment.
        if (!hasPlayedFrameRef.current) {
          armFatalWatchdog(nativeAndroid ? 16_000 : 12_000);
        }
        if (pendingRelayResumeTime !== null) {
          const target = pendingRelayResumeTime;
          if (!Number.isFinite(video.duration) || target < video.duration - 2) {
            hls.startLoad(target);
            if (video.readyState >= 1) {
              pendingRelayResumeTime = null;
              resumedRef.current = true;
              video.currentTime = target;
              recoveryBaselineTime = target;
            }
          } else {
            pendingRelayResumeTime = null;
          }
        }
        const rawLevels = hls.levels ?? [];
        const dedup = new Map<string, QualityLevelOption>();
        const parsedVariants: { url: string; bandwidth: number; height: number | null }[] = [];
        rawLevels.forEach((lvl, idx) => {
          const height = lvl.height || 0;
          const bitrate = lvl.bitrate ?? 0;
          const lvlUrl = Array.isArray(lvl.url) ? lvl.url[0] : (lvl as unknown as { url?: string }).url;
          if (typeof lvlUrl === "string" && lvlUrl) {
            parsedVariants.push({
              url: lvlUrl,
              bandwidth: bitrate,
              height: height > 0 ? height : null,
            });
          }
          if (!height && !bitrate) return;
          const label = height > 0 ? `${height}p` : `${Math.max(1, Math.round(bitrate / 1000))} kbps`;
          const key = height > 0 ? `h:${height}` : `l:${label}`;
          const prev = dedup.get(key);
          if (!prev || bitrate > prev.bitrate) {
            dedup.set(key, {
              index: idx,
              height,
              bitrate,
              label,
            });
          }
        });
        if (parsedVariants.length > 0 && !getCachedMasterManifest(playlist)?.variants?.length) {
          setCachedMasterManifest(playlist, parsedVariants);
        }
        seedActivePlayerManifest({
          playlistUrl: playlist,
          levels: rawLevels,
          videoHeight: video.videoHeight,
          duration: Number.isFinite(video.duration) && video.duration > 1 ? video.duration : null,
        });
        const sorted = [...dedup.values()].sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
        setLevels(sorted);
        syncHlsAudioTracks();

        const autoCap = resolveAutoLevelCapping(sorted, runtimeWin, governorMaxHeightRef.current);
        const pendingHeight = pendingQualityHeightRef.current;
        const pendingMatch =
          pendingHeight !== null ? sorted.find((l) => l.height === pendingHeight) ?? null : null;
        const match =
          pendingMatch ?? resolvePreferredQualityLevel(sorted, playbackPrefsRef.current.preferredQuality);
        if (pendingMatch) {
          pendingQualityHeightRef.current = null;
        }
        if (match) {
          baselineAutoLevelCapping = -1;
          hls.autoLevelCapping = -1;
          hls.currentLevel = match.index;
          setSelectedLevel(match.index);
          if (match.height > 0) setActiveHeight(match.height);
        } else {
          baselineAutoLevelCapping = autoCap;
          hls.autoLevelCapping = autoCap;
        }
        if (pendingSwap) {
          applyInitialSettings();
        }
        if (!pendingSwap || !pendingSwap.paused) {
          tryAutoplay();
        }
      });

      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
        syncHlsAudioTracks();
      });

      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => {
        if (disposed || !hls) return;
        setActiveAudioTrack(typeof data?.id === "number" ? data.id : hls.audioTrack);
      });

      hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
        if (disposed || !hls) return;
        const levelDuration =
          typeof data?.details?.totalduration === "number" &&
          Number.isFinite(data.details.totalduration) &&
          data.details.totalduration > 1
            ? data.details.totalduration
            : Number.isFinite(video.duration) && video.duration > 1
              ? video.duration
              : null;
        if (levelDuration && levelDuration > 1) {
          setDuration((prev) => resolveSafeDurationUpdate(prev, levelDuration));
        }
        if (!longFormAppliedRef.current) {
          const segCount = Array.isArray(data?.details?.fragments)
            ? data.details.fragments.length
            : null;
          const longForm = resolveLongFormHlsTuning({
            durationSec: levelDuration,
            segmentCount: segCount,
            isMobile: nativeAndroid || isMobileViewport(runtimeWin),
            isNativeAndroid: nativeAndroid,
            isLowMemory: isLowMemoryDevice(runtimeWin),
          });
          if (longForm) {
            longFormAppliedRef.current = true;
            hls.config.maxBufferLength = longForm.maxBufferLength;
            hls.config.maxMaxBufferLength = longForm.maxMaxBufferLength;
            hls.config.backBufferLength = longForm.backBufferLength;
            hls.config.maxBufferSize = longForm.maxBufferSize;
            hls.config.manifestLoadingTimeOut = longForm.manifestLoadingTimeOut;
            hls.config.levelLoadingTimeOut = longForm.levelLoadingTimeOut;
            hls.config.fragLoadingTimeOut = longForm.fragLoadingTimeOut;
            hls.config.fragLoadingMaxRetry = longForm.fragLoadingMaxRetry;
            baselineHlsBufferConfig = {
              maxBufferLength: longForm.maxBufferLength,
              maxMaxBufferLength: longForm.maxMaxBufferLength,
              backBufferLength: longForm.backBufferLength,
              maxBufferSize: longForm.maxBufferSize,
            };
          }
        }
        seedActivePlayerManifest({
          playlistUrl: playlist,
          levels: hls.levels,
          videoHeight: video.videoHeight,
          duration: levelDuration,
        });
        if (hasPlayedFrameRef.current) return;
        armFatalWatchdog(nativeAndroid ? 15_000 : 11_000);
      });

      let lastEwmaPersistAt = 0;
      hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
        consecutiveNonFatalFragErrors = 0;
        relayNetworkRetries = 0;
        httpFsm.recordSuccess();
        const nowMs = Date.now();
        if (lastRecoveryAt > 0 && nowMs - lastRecoveryAt >= 30_000) {
          mediaRecoveries = 0;
          quotaRecoveries = 0;
          lastRecoveryAt = 0;
        }
        if (hls && nowMs - lastEwmaPersistAt >= 10_000) {
          const bw = hls.bandwidthEstimate;
          if (typeof bw === "number" && Number.isFinite(bw) && bw > 0) {
            lastEwmaPersistAt = nowMs;
            writePersistedEwmaBandwidth(bw);
          }
        }
        const fragLoadedBytes =
          typeof data?.frag?.stats?.loaded === "number" && Number.isFinite(data.frag.stats.loaded)
            ? data.frag.stats.loaded
            : 0;
        const fragObj = data?.frag as object | undefined;
        const alreadyRecorded = fragObj ? (recordedFragBytes.get(fragObj) ?? 0) : 0;
        const remainingBytes = Math.max(0, fragLoadedBytes - alreadyRecorded);
        if (remainingBytes > 0) {
          if (fragObj) recordedFragBytes.set(fragObj, alreadyRecorded + remainingBytes);
          byteWatchdog.recordBytes(remainingBytes);
        }
        const loading = data?.frag?.stats?.loading;
        if (loading && Number.isFinite(loading.start)) {
          if (Number.isFinite(loading.end) && loading.end >= loading.start) {
            hlsTelemetryRef.current.lastFragLoadMs = Math.round(loading.end - loading.start);
          }
          if (Number.isFinite(loading.first) && loading.first >= loading.start) {
            hlsTelemetryRef.current.lastFragTtfbMs = Math.round(loading.first - loading.start);
          }
        }
        if (disposed) return;
        if (hasPlayedFrameRef.current) {
          clearRecoveryWatchdog();
          return;
        }
        armFatalWatchdog(nativeAndroid ? 12_000 : 9_000);
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
        if (disposed || !hls) return;
        const level = hls.levels?.[data.level];
        if (level?.height) setActiveHeight(level.height);
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (disposed || !hls) return;

        // MSE QuotaExceededError / bufferFullError: aggressively trim back-buffer, step down ABR, and cap retries
        const errObj = (data as { err?: { name?: string; message?: string } }).err;
        const isQuotaError =
          data.details === "bufferFullError" ||
          errObj?.name === "QuotaExceededError" ||
          /QuotaExceededError/i.test(String(errObj?.message ?? ""));
        if (isQuotaError) {
          if (quotaRecoveries >= 2) {
            if (data.fatal) {
              emitFatal(video.currentTime || pendingRelayResumeTime || initialTimeRef.current);
            }
            return;
          }
          quotaRecoveries += 1;
          lastRecoveryAt = Date.now();
          hls.config.backBufferLength = 2;
          hls.config.maxBufferLength = Math.min(hls.config.maxBufferLength ?? 15, 8);
          hls.config.maxMaxBufferLength = Math.min(hls.config.maxMaxBufferLength ?? 25, 14);
          if (hls.levels?.length > 1 && hls.currentLevel > 0) {
            hls.autoLevelCapping = Math.max(0, hls.currentLevel - 1);
          }
          const trimEnd = Math.max(0, (Number.isFinite(video.currentTime) ? video.currentTime : 0) - 2);
          try {
            if (trimEnd > 0.5) {
              hls.trigger(Hls.Events.BUFFER_FLUSHING, {
                startOffset: 0,
                endOffset: trimEnd,
                type: null,
              });
            }
          } catch {
            /* ignore flush errors */
          }
          if (data.fatal) {
            try {
              hls.recoverMediaError();
            } catch {
              /* ignore */
            }
          }
          return;
        }

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          const statusCode =
            typeof data.response?.code === "number" && data.response.code > 0
              ? data.response.code
              : undefined;
          const retryAfterHeader = extractRetryAfterHeader(data.networkDetails);
          const retryAfterMs = retryAfterHeader ? parseRetryAfterMs(retryAfterHeader) : null;

          const isHttpError = typeof statusCode === "number" && statusCode >= 400;
          const isTimeoutError =
            data.details === "fragLoadTimeOut" ||
            data.details === "manifestLoadTimeOut" ||
            data.details === "levelLoadTimeOut";
          // On non-fatal segment errors while slow-but-alive (>= 4 KB/s), don't prematurely escalate
          // unless it's an explicit HTTP 4xx/5xx error or load timeout that needs classification.
          if (!data.fatal && !isHttpError && !isTimeoutError && byteWatchdog.isAlive()) {
            return;
          }

          if (
            data.fatal &&
            (statusCode === 401 || statusCode === 403 || statusCode === 410) &&
            throughRelay &&
            !tokenRefreshInFlight
          ) {
            const refreshFn = onRefreshStreamUrlRef.current;
            const fsmAction = httpFsm.onError({
              statusCode,
              retryAfterMs,
              throughRelay,
              canRefreshToken: Boolean(refreshFn),
            });
            if (fsmAction.type === "refresh-token" && refreshFn) {
              tokenRefreshInFlight = true;
              if (tokenRefreshTimer) window.clearTimeout(tokenRefreshTimer);
              const fallbackAt = video.currentTime || pendingRelayResumeTime || initialTimeRef.current;
              tokenRefreshTimer = window.setTimeout(() => {
                tokenRefreshTimer = null;
                tokenRefreshInFlight = false;
                if (!disposed) {
                  emitFatal(fallbackAt, { statusCode });
                }
              }, 8_000);
              void Promise.resolve(refreshFn())
                .then((refreshed) => {
                  tokenRefreshInFlight = false;
                  if (disposed) return;
                  if (refreshed === false) {
                    if (tokenRefreshTimer) {
                      window.clearTimeout(tokenRefreshTimer);
                      tokenRefreshTimer = null;
                    }
                    emitFatal(fallbackAt, { statusCode });
                  }
                })
                .catch(() => {
                  tokenRefreshInFlight = false;
                  if (disposed) return;
                  if (tokenRefreshTimer) {
                    window.clearTimeout(tokenRefreshTimer);
                    tokenRefreshTimer = null;
                  }
                  emitFatal(fallbackAt, { statusCode });
                });
              return;
            }
          }

          const decision = classifyHlsNetworkError({
            fatal: Boolean(data.fatal),
            details: data.details,
            statusCode,
            retryAfterMs,
            throughRelay,
            relayRetries: relayNetworkRetries,
            consecutiveNonFatal: consecutiveNonFatalFragErrors,
          });

          if (decision.action === "ignore") return;
          if (decision.action === "track-non-fatal") {
            consecutiveNonFatalFragErrors = decision.nextConsecutiveNonFatal;
            return;
          }
          if (decision.action === "switch-relay") {
            syncRelayTelemetry(true);
            consecutiveNonFatalFragErrors = 0;
            markHostNeedsRelay(playlist);
            if (video.currentTime > 0.5) {
              pendingRelayResumeTime = video.currentTime;
            }
            armFatalWatchdog(nativeAndroid ? 16_000 : 12_000, true);
            hls.loadSource(relayedPlaylist(playlist));
            return;
          }
          if (decision.action === "retry-with-backoff") {
            relayNetworkRetries = decision.nextRelayRetries;
            if (retryBackoffTimer) window.clearTimeout(retryBackoffTimer);
            armFatalWatchdog(decision.delayMs + (nativeAndroid ? 14_000 : 10_000), true);
            retryBackoffTimer = window.setTimeout(() => {
              retryBackoffTimer = null;
              if (disposed || !hls) return;
              hls.startLoad();
            }, decision.delayMs);
            return;
          }

          emitFatal(video.currentTime || pendingRelayResumeTime || initialTimeRef.current, decision.info);
          return;
        }

        if (!data.fatal) return;

        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (mediaRecoveries === 0) {
            mediaRecoveries += 1;
            lastRecoveryAt = Date.now();
            hls.recoverMediaError();
            return;
          }
          if (mediaRecoveries === 1) {
            mediaRecoveries += 1;
            lastRecoveryAt = Date.now();
            hls.swapAudioCodec();
            hls.recoverMediaError();
            return;
          }
        }

        emitFatal(video.currentTime || pendingRelayResumeTime || initialTimeRef.current);
      });

      hls.attachMedia(video);
      hls.loadSource(throughRelay ? relayedPlaylist(playlist) : playlist);
      hlsRef.current = hls;
    };

    start().catch(() => {
      if (!disposed) emitFatal(video.currentTime || pendingRelayResumeTime || initialTimeRef.current);
    });

    return () => {
      disposed = true;
      clearWatchdogs();
      if (proactiveRefreshTimer) {
        window.clearTimeout(proactiveRefreshTimer);
        proactiveRefreshTimer = null;
      }
      clearWatchdogsRef.current = null;
      clearP0PlaybackState();
      const isGaplessHandoff = Boolean(gaplessPromotedRef.current);
      if (hasLoadedSourceRef.current && video && !isGaplessHandoff) {
        hotSwapSnapshotRef.current = capturePlaybackSwapSnapshot(
          video,
          clockStore.getCurrentTime(),
          speedRef.current
        );
      }
      if (
        episodeKey &&
        video &&
        hasPlayedFrameRef.current &&
        video.currentTime >= 5 &&
        Number.isFinite(video.duration) &&
        video.duration > 30
      ) {
        saveResumeTime(episodeKey, video.currentTime, video.duration, { immediate: true });
      }
      detachNativeAudioListeners?.();
      detachNativeAudioListeners = null;
      video.removeEventListener("loadedmetadata", onLoadedMeta);
      video.removeEventListener("loadeddata", onFirstFrame);
      video.removeEventListener("playing", onFirstFrame);
      video.removeEventListener("timeupdate", onRecoveryTimeUpdate);
      video.removeEventListener("progress", onNativeProgress);
      video.removeEventListener("error", onVideoError);
      byteWatchdog.reset();
      if (byteWatchdogRef.current === byteWatchdog) {
        byteWatchdogRef.current = null;
      }
      activeStartPositionRef.current = null;
      if (hlsRef.current === hls) {
        hlsRef.current = null;
      }
      try {
        hls?.destroy();
      } catch {
        /* ignore */
      }
      hls = null;
      if (!isGaplessHandoff || video !== videoRef.current) {
        video.removeAttribute("src");
        video.load();
      }
    };
  }, [
    playlist,
    preferRelay,
    episodeKey,
    flashBadge,
    clockStore,
    emitFatal,
  ]);

  /* Apply live playback speed preference updates without restarting the HLS stream */
  useEffect(() => {
    const clean = clampPlaybackSpeed(effectiveSpeedRef.current);
    const video = videoRef.current;
    if (video && video.playbackRate !== clean) {
      video.playbackRate = clean;
    }
    setSpeed(clean);
  }, [playbackPrefs.defaultSpeed]);

  useEffect(() => {
    const clean = clampPlaybackSpeed(effectiveAnimePrefs.speed);
    const video = videoRef.current;
    if (video && video.playbackRate !== clean) {
      video.playbackRate = clean;
    }
    setSpeed(clean);
  }, [effectiveAnimePrefs.speed, activeSlot]);

  /* Apply live quality preference updates without tearing down HLS or discarding buffers */
  useEffect(() => {
    const hls = hlsRef.current;
    if (!hls || !levels.length) return;
    if (playbackPrefs.preferredQuality === "auto") {
      const runtimeWin = typeof window !== "undefined" ? (window as unknown as HlsRuntimeWindowLike) : null;
      hls.autoLevelCapping = resolveAutoLevelCapping(levels, runtimeWin, governorMaxHeightRef.current);
      hls.currentLevel = -1;
      setSelectedLevel(-1);
      return;
    }
    const match = resolvePreferredQualityLevel(levels, playbackPrefs.preferredQuality);
    if (match) {
      hls.autoLevelCapping = -1;
      hls.currentLevel = match.index;
      setSelectedLevel(match.index);
      setActiveHeight(match.height);
    }
  }, [playbackPrefs.preferredQuality, levels]);

  /* Mid-playback stall watchdog + playback event synchronization */
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let lastSaved = 0;
    const stallWatchdog = createStallWatchdog({
      video,
      hasPlayedFrame: () => hasPlayedFrameRef.current,
      isNativeHls: () => !hlsRef.current && !isProgressiveVideoUrl(playlist),
      isByteProgressAlive: () => Boolean(byteWatchdogRef.current?.isAlive()),
      onNudge: () => {
        if (byteWatchdogRef.current?.isAlive()) return;
        const target = Number.isFinite(video.currentTime) && video.currentTime >= 0 ? video.currentTime : undefined;
        if (target !== undefined && !recoveryLoopGuardRef.current.canAttempt("reload", target)) {
          return;
        }
        if (target !== undefined) {
          recoveryLoopGuardRef.current.recordAttempt("reload", target);
        }
        hlsRef.current?.startLoad(target);
      },
      onBeforeEscalate: (currentTime) => {
        const activeHls = hlsRef.current;
        if (!activeHls || !activeHls.levels || activeHls.levels.length < 2) return false;
        const abrLevels = activeHls.levels.map((lvl, idx) => ({
          index: idx,
          height: lvl.height || 0,
          bitrate: lvl.bitrate ?? 0,
        }));
        const activeLevelIdx = activeHls.currentLevel >= 0 ? activeHls.currentLevel : activeHls.loadLevel;
        const step = abrStepDownRef.current.tryStepDown({
          levels: abrLevels,
          currentLevelIndex: activeLevelIdx,
          currentCapIndex: activeHls.autoLevelCapping,
          isAutoMode: selectedLevelRef.current === -1,
        });
        if (step.steppedDown && step.targetLevel) {
          activeHls.autoLevelCapping = step.targetLevel.index;
          activeHls.nextLevel = step.targetLevel.index;
          if (recoveryLoopGuardRef.current.canAttempt("reload", currentTime)) {
            recoveryLoopGuardRef.current.recordAttempt("reload", currentTime);
            activeHls.startLoad(currentTime);
          }
          if (step.targetLevel.height > 0) {
            flashBadge(`Auto → ${step.targetLevel.height}p`, "center");
          }
          return true;
        }
        return false;
      },
      onEscalate: (currentTime) => {
        if (episodeKey && Number.isFinite(video.duration) && video.duration > 30) {
          saveResumeTime(episodeKey, currentTime, video.duration, { immediate: true });
        }
        emitFatal(currentTime);
      },
    });
    clearStallTimersRef.current = stallWatchdog.clear;

    const onTime = () => {
      if (stallWatchdog.onTimeUpdate(video.currentTime)) {
        setBuffering(false);
      }
      if (video.videoWidth > 0 && video.readyState >= 2 && !hasPlayedFrameRef.current) {
        hasPlayedFrameRef.current = true;
        setHasFirstFrame(true);
      }
      const t = video.currentTime;
      const d = Number.isFinite(video.duration) ? video.duration : 0;
      if (t > 0) {
        recoveryLoopGuardRef.current.resetOnProgress(t);
      }
      const loop = abLoopRef.current;
      if (loop.a !== null && loop.b !== null && loop.b > loop.a + 0.25 && t >= loop.b) {
        video.currentTime = loop.a;
        clockStore.setCurrentTime(loop.a);
        return;
      }
      if (
        shouldAcceptClockTimeUpdate({
          nextTimeSec: t,
          currentClockSec: clockStore.getCurrentTime(),
          pendingResumeSec: activeStartPositionRef.current,
          hasPlayedFrame: hasPlayedFrameRef.current,
        })
      ) {
        clockStore.setCurrentTime(t);
      }
      if (d > 0) {
        setDuration((prev) => {
          const safe = resolveSafeDurationUpdate(prev, d);
          return Math.abs(prev - safe) > 0.25 ? safe : prev;
        });
        if (d > 1) setCachedPlaylistDuration(playlist, d);
      }
      if (t > 1) onProgressRef.current?.(t, d);

      const activeBufEnd = resolveActiveBufferedEnd(video.buffered, t);
      clockStore.setBufferedEnd(activeBufEnd);
      reportP0PlaybackBuffer(!video.paused, Math.max(0, activeBufEnd - t));

      if (playbackPrefs.resumePosition && episodeKey && d > 30 && Math.abs(t - lastSaved) >= 5) {
        lastSaved = t;
        saveResumeTime(episodeKey, t, d);
        notifyAndroidPlaybackTimestamp(t);
      }

      for (let i = 0; i < mergedSkipMarkers.length; i += 1) {
        const marker = mergedSkipMarkers[i];
        if (t >= marker.start && t < marker.end - 1) {
          const markerId = skipMarkerId(marker);
          const meta = skipPromptMeta(marker.type);
          const isOutro = marker.type === "ed" || marker.type === "mixed-ed";
          const shouldAutoSkip =
            ((marker.type === "op" || marker.type === "mixed-op") && playbackPrefs.autoSkipIntro) ||
            (isOutro && playbackPrefs.autoSkipOutro) ||
            (marker.type === "recap" && playbackPrefs.autoSkipRecap);

          if (shouldAutoSkip && !autoSkippedRef.current.has(markerId)) {
            autoSkippedRef.current.add(markerId);
            const prevTime = video.currentTime;
            video.currentTime = marker.end;
            clockStore.setCurrentTime(marker.end);
            flashBadge(meta.badgeText, "center");
            setSkipPrompt(null);
            const undoState: AutoSkipUndoState = {
              id: markerId,
              label: meta.label,
              previousTime: Math.max(0, prevTime),
              skippedTo: Math.max(0, marker.end),
              expiresAt: Date.now() + AUTO_SKIP_UNDO_DURATION_MS,
            };
            setAutoSkipUndo(undoState);
            if (autoSkipUndoTimerRef.current !== null) {
              window.clearTimeout(autoSkipUndoTimerRef.current);
            }
            autoSkipUndoTimerRef.current = window.setTimeout(() => {
              autoSkipUndoTimerRef.current = null;
              setAutoSkipUndo(null);
            }, AUTO_SKIP_UNDO_DURATION_MS);
            return;
          }
          if (isOutro && !outroNotifiedRef.current) {
            outroNotifiedRef.current = true;
            onOutroStartRef.current?.();
          }
          if (playbackPrefs.showSkipButtons) {
            setSkipPrompt((prev) =>
              prev && prev.id === markerId && prev.to === marker.end
                ? prev
                : {
                    id: markerId,
                    label: meta.label,
                    badgeText: meta.badgeText,
                    from: marker.start,
                    to: marker.end,
                    type: marker.type,
                  }
            );
            return;
          }
          break;
        }
      }
      setSkipPrompt((prev) => (prev === null ? prev : null));
    };

    const onBufferProgress = () => {
      clockStore.setBufferedEnd(resolveActiveBufferedEnd(video.buffered, video.currentTime));
    };

    let seekRecoveryTimer: number | null = null;
    const clearSeekRecoveryTimer = () => {
      if (seekRecoveryTimer !== null) {
        window.clearTimeout(seekRecoveryTimer);
        seekRecoveryTimer = null;
      }
    };
    const armSeekRecovery = (targetTime: number) => {
      clearSeekRecoveryTimer();
      if (video.paused || !hlsRef.current) return;
      seekRecoveryTimer = window.setTimeout(() => {
        seekRecoveryTimer = null;
        if (video.paused || !hlsRef.current) return;
        const cur = Number.isFinite(video.currentTime) ? video.currentTime : targetTime;
        if (video.readyState >= 3 && isTimeBuffered(video.buffered, cur)) return;
        // If a small MSE keyframe gap exists right after the seek point, nudge into the buffered range
        try {
          for (let i = 0; i < video.buffered.length; i += 1) {
            const start = video.buffered.start(i);
            const end = video.buffered.end(i);
            if (start > cur && start - cur <= 1.5 && end > start + 0.1) {
              video.currentTime = start + 0.05;
              return;
            }
          }
        } catch {
          // ignore TimeRanges access errors
        }
        // Never abort an actively downloading 1080p segment on mobile networks.
        const isAlive = Boolean(byteWatchdogRef.current?.isAlive());
        if (
          !shouldTriggerSeekRecoveryReload({
            paused: video.paused,
            readyState: video.readyState,
            buffered: video.buffered,
            currentTime: cur,
            isByteProgressAlive: isAlive,
          })
        ) {
          return;
        }
        if (!recoveryLoopGuardRef.current.canAttempt("reload", cur)) {
          return;
        }
        recoveryLoopGuardRef.current.recordAttempt("reload", cur);
        hlsRef.current.stopLoad();
        hlsRef.current.startLoad(cur);
      }, 4_500);
    };

    const onPlay = () => {
      clearSeekRecoveryTimer();
      stallWatchdog.onMediaReady();
      setPlaying(true);
      setBuffering(false);
    };
    const onPause = () => {
      clearSeekRecoveryTimer();
      stallWatchdog.clear();
      setPlaying(false);
      if (playbackPrefs.resumePosition && episodeKey && Number.isFinite(video.duration)) {
        saveResumeTime(episodeKey, video.currentTime, video.duration, { immediate: true });
      }
    };
    const onWaiting = () => {
      setBuffering(true);
      if (video.paused) {
        clearSeekRecoveryTimer();
        stallWatchdog.clear();
        return;
      }
      stallWatchdog.arm();
    };
    const onStalled = () => {
      if (video.paused || !hasPlayedFrameRef.current) return;
      setBuffering(true);
      stallWatchdog.arm();
    };
    const onSeeking = () => {
      const target = video.currentTime;
      const wasNudge = stallWatchdog.isNudgeInFlight();
      stallWatchdog.onSeeking(target);
      const nowMs = Date.now();
      const kicked = kickHlsSeekLoad(hlsRef.current, video.buffered, target, {
        isInternalNudge: wasNudge,
        activeStartPositionSec: activeStartPositionRef.current,
        isByteProgressAlive: Boolean(byteWatchdogRef.current?.isAlive()),
        lastKick: lastSeekKickRef.current,
        now: nowMs,
      });
      if (kicked) {
        lastSeekKickRef.current = { time: target, at: nowMs };
      }
      if (!wasNudge && activeStartPositionRef.current === null) {
        armSeekRecovery(target);
      }
    };
    const onSeeked = () => {
      if (!draggingRef.current) {
        getSharedZenkaiGpuHub().pacing.setScrubbing(false);
      }
      if (video.readyState >= 3) {
        clearSeekRecoveryTimer();
        setBuffering(false);
      }
    };
    const onEndedEvent = () => {
      clearSeekRecoveryTimer();
      stallWatchdog.clear();
    };
    const onCanPlay = () => {
      clearSeekRecoveryTimer();
      stallWatchdog.onMediaReady();
      setBuffering(false);
    };
    const onVolume = () => {
      if (volumeDragActiveRef.current) return;
      setVolume(video.volume);
      const isMutedNow = video.muted || video.volume === 0;
      setMuted(isMutedNow);
      if (!isMutedNow) setMutedByPolicy(false);
    };
    const onDuration = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        setDuration((prev) => resolveSafeDurationUpdate(prev, video.duration));
        if (video.duration > 1 || video.videoHeight > 0) {
          seedActivePlayerManifest({
            playlistUrl: playlist,
            levels: hlsRef.current?.levels,
            videoHeight: video.videoHeight,
            duration: video.duration > 1 ? video.duration : null,
          });
        }
      }
    };

    video.addEventListener("timeupdate", onTime);
    video.addEventListener("progress", onBufferProgress);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("stalled", onStalled);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("ended", onEndedEvent);
    video.addEventListener("canplay", onCanPlay);
    video.addEventListener("volumechange", onVolume);
    video.addEventListener("durationchange", onDuration);
    video.addEventListener("loadedmetadata", onDuration);

    return () => {
      clearSeekRecoveryTimer();
      stallWatchdog.clear();
      clearStallTimersRef.current = null;
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("progress", onBufferProgress);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("stalled", onStalled);
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("ended", onEndedEvent);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("volumechange", onVolume);
      video.removeEventListener("durationchange", onDuration);
      video.removeEventListener("loadedmetadata", onDuration);
    };
  }, [
    mergedSkipMarkers,
    episodeKey,
    playbackPrefs.autoSkipIntro,
    playbackPrefs.autoSkipOutro,
    playbackPrefs.autoSkipRecap,
    playbackPrefs.showSkipButtons,
    playbackPrefs.resumePosition,
    flashBadge,
    clockStore,
    emitFatal,
    activeSlot,
  ]);

  /* Spoiler-Free Timeline Hype Heatmap (strictly lazy-loaded) */
  const recordLocalHype = useCallback(
    (kind: HypeSignalKind) => {
      const video = videoRef.current;
      if (!episodeKey || !video || !Number.isFinite(video.duration) || video.duration <= 0) return;
      const currentSec = video.currentTime;
      const totalSec = video.duration;
      void import("@/lib/hypeHeatmap")
        .then((mod) => {
          const buckets = mod.recordHypeSignal(episodeKey, currentSec, totalSec, kind);
          if (isMountedRef.current && performancePrefs.hypeHeatmap) {
            setHypeHeatmapPath(mod.buildHypeHeatmapSvgPath(buckets));
          }
          const idx = mod.timeToBucketIndex(currentSec, totalSec);
          // Phase 5: accumulate locally and flush once with LDP noise on pause / episode end
          mod.getSharedHypeLdpBatcher().enqueue(episodeKey, idx, kind);
        })
        .catch(() => undefined);
    },
    [episodeKey, performancePrefs.hypeHeatmap]
  );

  // Flush accumulated LDP hype signals in a single privacy-preserving batch on pause or unmount
  useEffect(() => {
    if (!episodeKey) return;
    if (!playing) {
      void import("@/lib/hypeHeatmap")
        .then((mod) => mod.getSharedHypeLdpBatcher().flush(episodeKey))
        .catch(() => undefined);
    }
  }, [episodeKey, playing]);

  useEffect(() => {
    if (!episodeKey) return;
    return () => {
      void import("@/lib/hypeHeatmap")
        .then((mod) => mod.getSharedHypeLdpBatcher().flush(episodeKey))
        .catch(() => undefined);
    };
  }, [episodeKey]);

  useEffect(() => {
    if (!performancePrefs.hypeHeatmap || !episodeKey) {
      setHypeHeatmapPath(null);
      return;
    }
    let alive = true;
    void import("@/lib/hypeHeatmap")
      .then((mod) =>
        mod.loadEpisodeHypeBuckets(episodeKey).then((buckets) => {
          if (alive) {
            setHypeHeatmapPath(mod.buildHypeHeatmapSvgPath(buckets));
          }
        })
      )
      .catch(() => {
        if (alive) setHypeHeatmapPath(null);
      });
    return () => {
      alive = false;
    };
  }, [episodeKey, performancePrefs.hypeHeatmap]);

  /* Serverless Liquid Watch Party (strictly lazy-loaded) */
  const broadcastPartyEvent = useCallback(
    (kind: "sync" | "skip", overrideTime?: number, overridePlaying?: boolean, skipLabel?: string) => {
      if (suppressPartyBroadcastRef.current) return;
      const session = watchPartySessionRef.current;
      const video = videoRef.current;
      if (!session || !video) return;
      if (!canPartyControlPlayback(partyRoleRef.current, partyControlModeRef.current)) return;
      session.broadcastSync({
        kind,
        playing: overridePlaying ?? !video.paused,
        currentTime: overrideTime ?? video.currentTime,
        playbackRate: speedRef.current,
        skipLabel,
      });
    },
    []
  );

  const pushFloatingReaction = useCallback((evt: WatchPartyReactionEvent) => {
    const leftPct = 14 + Math.round(Math.random() * 72);
    setFloatingReactions((prev) => [...prev.slice(-11), { ...evt, leftPct }]);
    window.setTimeout(() => {
      setFloatingReactions((prev) => prev.filter((item) => item.id !== evt.id));
    }, 2200);
  }, []);

  const connectPartyRoom = useCallback(
    (code: string | null, role: WatchPartyRole) => {
      watchPartySessionRef.current?.disconnect();
      watchPartySessionRef.current = null;
      void import("@/lib/watchParty")
        .then(async (mod) => {
          if (!isMountedRef.current) return;
          const resolvedCode = mod.normalizeRoomCode(code) || mod.generateRoomCode();
          const session = mod.createWatchPartySession({
            roomCode: resolvedCode,
            participantName: role === "host" ? "Host" : "Guest",
            role,
            onStatusChange: (nextStatus, reason) => {
              if (!isMountedRef.current) return;
              setPartyStatus(nextStatus);
              setPartyReason(reason ?? null);
            },
            onParticipantsChange: (list) => {
              if (isMountedRef.current) setPartyParticipants(list);
            },
            onRemoteSync: (payload) => {
              const video = videoRef.current;
              if (!video || !isMountedRef.current) return;
              const activeSession = watchPartySessionRef.current;
              const clockOffsetMs = activeSession ? activeSession.syncClock.getOffsetMs() : 0;
              const targetTime = mod.computeRttCompensatedTargetTime({
                remoteTime: payload.currentTime,
                playing: payload.playing,
                playbackRate: payload.playbackRate,
                sentAt: payload.sentAt,
                nowMs: Date.now() + clockOffsetMs,
              });
              const action = activeSession
                ? activeSession.driftPll.update({
                    localTime: video.currentTime,
                    targetTime,
                    playing: payload.playing,
                    baseRate: speedRef.current,
                  })
                : mod.computeDriftLockAction({
                    localTime: video.currentTime,
                    targetTime,
                    playing: payload.playing,
                    baseRate: speedRef.current,
                  });
              suppressPartyBroadcastRef.current = true;
              try {
                if (action.mode === "seek") {
                  video.currentTime = action.targetTime;
                  clockStore.setCurrentTime(action.targetTime);
                  video.playbackRate = speedRef.current;
                } else if (action.mode === "rate") {
                  video.playbackRate = action.playbackRate;
                  if (driftResetTimerRef.current) window.clearTimeout(driftResetTimerRef.current);
                  driftResetTimerRef.current = window.setTimeout(() => {
                    if (videoRef.current) videoRef.current.playbackRate = speedRef.current;
                  }, 2500);
                } else if (Math.abs(video.playbackRate - speedRef.current) > 0.005) {
                  video.playbackRate = speedRef.current;
                }
                if (payload.playing && video.paused) {
                  void video.play().catch(() => undefined);
                } else if (!payload.playing && !video.paused) {
                  video.pause();
                }
                if (payload.kind === "skip" && payload.skipLabel) {
                  flashBadge(`Party: ${payload.skipLabel}`, "center");
                }
              } finally {
                window.setTimeout(() => {
                  suppressPartyBroadcastRef.current = false;
                }, 250);
              }
            },
            onReaction: (evt) => {
              if (!isMountedRef.current) return;
              pushFloatingReaction(evt);
            },
            onControlModeChange: (nextMode) => {
              if (!isMountedRef.current) return;
              setPartyControlMode(nextMode);
              flashBadge(
                nextMode === "democratic" ? "Party: Democratic controls" : "Party: Host-only controls",
                "center"
              );
            },
            onQueueChange: (items) => {
              if (!isMountedRef.current) return;
              setPartyQueue(items);
            },
            onAdvanceEpisode: (evt) => {
              if (!isMountedRef.current) return;
              flashBadge(`Party advancing to Ep ${evt.item.episodeNumber}`, "center");
              onNavigatePartyEpisode?.(evt.item.animeId, evt.item.episodeNumber);
            },
            onChatMessage: (msg) => {
              if (!isMountedRef.current) return;
              setPartyChat((prev) => [...prev.slice(-79), msg]);
              if (!watchPartyOpenRef.current) {
                setPartyUnreadChat((c) => c + 1);
              }
            },
            onPollChange: (nextPoll) => {
              if (!isMountedRef.current) return;
              setPartyPoll(nextPoll);
            },
            onPollVote: (vote) => {
              if (!isMountedRef.current) return;
              setPartyPoll((prev) =>
                prev ? mod.applyPollVote(prev, vote.voterId, vote.optionId, vote.pollId) : prev
              );
            },
            onRoleChange: (nextRole) => {
              if (!isMountedRef.current) return;
              setPartyRole(nextRole);
              if (nextRole === "host") {
                flashBadge("Party: You are now the host", "center");
              }
            },
          });
          watchPartySessionRef.current = session;
          setPartyCode(session.roomCode);
          setPartyRole(role);
          onPartyCodeChange?.(session.roomCode);
          await session.connect();
        })
        .catch(() => {
          if (isMountedRef.current) {
            setPartyStatus("unavailable");
            setPartyReason("Watch Party could not be initialized.");
          }
        });
    },
    [clockStore, flashBadge, onNavigatePartyEpisode, onPartyCodeChange, pushFloatingReaction]
  );

  const handleCreateWatchParty = useCallback(() => {
    connectPartyRoom(null, "host");
  }, [connectPartyRoom]);

  const handleJoinWatchParty = useCallback(
    (code: string) => {
      connectPartyRoom(code, "guest");
    },
    [connectPartyRoom]
  );

  const handleLeaveWatchParty = useCallback(() => {
    watchPartySessionRef.current?.disconnect();
    watchPartySessionRef.current = null;
    setPartyCode(null);
    setPartyStatus("idle");
    setPartyReason(null);
    setPartyParticipants([]);
    setPartyControlMode("host-only");
    setPartyQueue([]);
    setPartyChat([]);
    setPartyUnreadChat(0);
    setPartyPoll(null);
    onPartyCodeChange?.(null);
  }, [onPartyCodeChange]);

  const handleChangePartyControlMode = useCallback(
    (mode: WatchPartyControlMode) => {
      if (partyRoleRef.current !== "host") return;
      setPartyControlMode(mode);
      watchPartySessionRef.current?.broadcastControlMode(mode);
    },
    []
  );

  const handleAddPartyQueueItem = useCallback(
    (item: Omit<WatchPartyQueueItem, "id" | "addedBy" | "addedAt">) => {
      const created: WatchPartyQueueItem = {
        ...item,
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        addedBy: partyRoleRef.current === "host" ? "Host" : "Guest",
        addedAt: Date.now(),
      };
      const next = enqueuePartyQueue(partyQueueRef.current, created);
      setPartyQueue(next);
      watchPartySessionRef.current?.broadcastQueue(next);
    },
    []
  );

  const handleRemovePartyQueueItem = useCallback((id: string) => {
    const next = removePartyQueue(partyQueueRef.current, id);
    setPartyQueue(next);
    watchPartySessionRef.current?.broadcastQueue(next);
  }, []);

  const handlePlayNextFromPartyQueue = useCallback(() => {
    if (!canPartyControlPlayback(partyRoleRef.current, partyControlModeRef.current)) return;
    const popped = popNextPartyQueue(partyQueueRef.current);
    if (!popped.next) return;
    setPartyQueue(popped.rest);
    watchPartySessionRef.current?.broadcastQueue(popped.rest);
    watchPartySessionRef.current?.broadcastAdvanceEpisode(popped.next);
    onNavigatePartyEpisode?.(popped.next.animeId, popped.next.episodeNumber);
  }, [onNavigatePartyEpisode]);

  const handleSendPartyChat = useCallback((text: string) => {
    watchPartySessionRef.current?.sendChatMessage(text);
  }, []);

  const handleCreatePartyPoll = useCallback((question: string, options: string[]) => {
    const poll: WatchPartyPoll = {
      id: `poll-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      question: question.trim().slice(0, 120),
      options: options
        .map((label, idx) => ({ id: `opt-${idx}`, label: label.trim().slice(0, 60) }))
        .filter((o) => o.label.length > 0),
      votes: {},
      createdBy: partyRoleRef.current === "host" ? "Host" : "Guest",
      createdAt: Date.now(),
    };
    if (poll.options.length < 2) return;
    setPartyPoll(poll);
    watchPartySessionRef.current?.broadcastPoll(poll);
  }, []);

  const handleVotePartyPoll = useCallback(
    (optionId: string) => {
      if (!partyPoll) return;
      watchPartySessionRef.current?.votePoll(partyPoll.id, optionId);
    },
    [partyPoll]
  );

  const handleClearPartyPoll = useCallback(() => {
    setPartyPoll(null);
    watchPartySessionRef.current?.broadcastPoll(null);
  }, []);

  useEffect(() => {
    if (watchPartyOpen && partyUnreadChat > 0) {
      setPartyUnreadChat(0);
    }
  }, [watchPartyOpen, partyUnreadChat]);

  const handleSendPartyReaction = useCallback(
    (emoji: string) => {
      watchPartySessionRef.current?.sendReaction(emoji);
      recordLocalHype("hype-tap");
    },
    [recordLocalHype]
  );

  const handleCopyPartyInvite = useCallback(() => {
    if (!partyCode || typeof window === "undefined") return;
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("party", partyCode);
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        void navigator.clipboard.writeText(url.toString()).catch(() => undefined);
      }
      flashBadge(`Copied room ${partyCode}`, "center");
    } catch {
      /* ignore clipboard error */
    }
  }, [partyCode, flashBadge]);

  useEffect(() => {
    if (initialPartyCode && !partyCode && !watchPartySessionRef.current) {
      setWatchPartyOpen(true);
      connectPartyRoom(initialPartyCode, "guest");
    }
  }, [initialPartyCode, partyCode, connectPartyRoom]);

  useEffect(
    () => () => {
      if (driftResetTimerRef.current) window.clearTimeout(driftResetTimerRef.current);
      watchPartySessionRef.current?.disconnect();
      watchPartySessionRef.current = null;
    },
    []
  );

  /* Actions */
  const togglePlay = useCallback((showBezel = true) => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      if (showBezel) flashBezel("play");
      void video.play().catch(() => undefined);
      broadcastPartyEvent("sync", video.currentTime, true);
    } else {
      if (showBezel) flashBezel("pause");
      video.pause();
      setPlaying(false);
      broadcastPartyEvent("sync", video.currentTime, false);
    }
  }, [flashBezel, broadcastPartyEvent]);

  const seekBy = useCallback(
    (delta: number, labelOverride?: string) => {
      const video = videoRef.current;
      if (!video) return;
      const limit = Number.isFinite(video.duration) ? video.duration : Infinity;
      const nextTime = Math.max(0, Math.min(limit, video.currentTime + delta));
      video.currentTime = nextTime;
      const nowMs = Date.now();
      if (
        kickHlsSeekLoad(hlsRef.current, video.buffered, nextTime, {
          activeStartPositionSec: activeStartPositionRef.current,
          isByteProgressAlive: Boolean(byteWatchdogRef.current?.isAlive()),
          lastKick: lastSeekKickRef.current,
          now: nowMs,
        })
      ) {
        lastSeekKickRef.current = { time: nextTime, at: nowMs };
      }
      clockStore.setCurrentTime(nextTime);
      flashBadge(
        labelOverride ?? (delta > 0 ? `+${delta}s` : `${delta}s`),
        delta > 0 ? "right" : "left"
      );
      if (delta < 0) recordLocalHype("rewind");
      broadcastPartyEvent("sync", nextTime);
    },
    [flashBadge, clockStore, recordLocalHype, broadcastPartyEvent]
  );

  const seekToRatio = useCallback(
    (ratio: number, isFinal = true) => {
      const video = videoRef.current;
      if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
      const clamped = Math.max(0, Math.min(1, ratio));
      const nextTime = clamped * video.duration;
      video.currentTime = nextTime;
      if (isFinal !== false) {
        const nowMs = Date.now();
        if (
          kickHlsSeekLoad(hlsRef.current, video.buffered, nextTime, {
            activeStartPositionSec: activeStartPositionRef.current,
            isByteProgressAlive: Boolean(byteWatchdogRef.current?.isAlive()),
            lastKick: lastSeekKickRef.current,
            now: nowMs,
          })
        ) {
          lastSeekKickRef.current = { time: nextTime, at: nowMs };
        }
      }
      clockStore.setCurrentTime(nextTime);
      broadcastPartyEvent("sync", nextTime);
    },
    [clockStore, broadcastPartyEvent]
  );

  const skipOpening = useCallback(() => {
    if (skipPrompt) {
      autoSkippedRef.current.add(skipPrompt.id);
      persistConfirmedSkipReference({
        type: skipPrompt.type,
        start: skipPrompt.from,
        end: skipPrompt.to,
      });
      if (videoRef.current) {
        videoRef.current.currentTime = skipPrompt.to;
        clockStore.setCurrentTime(skipPrompt.to);
      }
      flashBadge(skipPrompt.badgeText, "center");
      broadcastPartyEvent("skip", skipPrompt.to, undefined, skipPrompt.badgeText);
      setSkipPrompt(null);
      return;
    }
    seekBy(85, "+85s OP Skip");
  }, [skipPrompt, seekBy, flashBadge, clockStore, broadcastPartyEvent, persistConfirmedSkipReference]);

  /* Android PiP RemoteAction bridge (Play/Pause, +10s Forward, Skip Intro, Dismiss) */
  useEffect(() => {
    const pipPlaying = playing && !audioOnlyMode;
    syncAndroidPipState(pipPlaying, pipPlaying && Boolean(skipPrompt));
    notifyAndroidVideoPlaybackActive(pipPlaying);
  }, [playing, audioOnlyMode, skipPrompt]);

  useEffect(() => {
    return () => {
      syncAndroidPipState(false, false);
      notifyAndroidVideoPlaybackActive(false);
      clearP0PlaybackState();
    };
  }, []);

  useEffect(() => {
    return subscribeAndroidPipActions((action) => {
      if (action === "toggle-play") {
        togglePlay();
      } else if (action === "forward-10") {
        seekBy(10);
      } else if (action === "skip-intro") {
        skipOpening();
      } else if (action === "pip-dismissed") {
        const video = videoRef.current;
        if (video && !video.paused) {
          video.pause();
        }
      }
    });
  }, [togglePlay, seekBy, skipOpening]);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = 0.85;
      setMutedByPolicy(false);
      flashBezel("unmute");
    } else {
      video.muted = true;
      flashBezel("mute");
    }
  }, [flashBezel]);

  const changeVolume = useCallback((next: number, showToast = false) => {
    const video = videoRef.current;
    if (!video) return;
    const clamped = Math.max(0, Math.min(1, next));
    video.volume = clamped;
    video.muted = clamped === 0;
    if (clamped > 0 && !volumeDragActiveRef.current) setMutedByPolicy(false);
    if (showToast) flashBadge(`Volume ${Math.round(clamped * 100)}%`, "center");
  }, [flashBadge]);

  const commitVolumeDrag = useCallback(() => {
    if (!volumeDragActiveRef.current) return;
    volumeDragActiveRef.current = false;
    const video = videoRef.current;
    if (!video) return;
    const isMutedNow = video.muted || video.volume === 0;
    setVolume(video.volume);
    setMuted(isMutedNow);
    if (!isMutedNow) setMutedByPolicy(false);
    if (volumeInputRef.current) {
      volumeInputRef.current.value = String(isMutedNow ? 0 : video.volume);
    }
  }, []);

  useEffect(() => {
    if (volumeDragActiveRef.current) return;
    if (volumeInputRef.current) {
      volumeInputRef.current.value = String(muted ? 0 : volume);
    }
  }, [muted, volume]);

  const chooseSpeed = useCallback(
    (next: number, keepOpen = false) => {
      const clean = clampPlaybackSpeed(next);
      const video = videoRef.current;
      if (video) video.playbackRate = clean;
      setSpeed(clean);
      if (animeId) {
        setAnimePref(animeId, { speed: clean });
      }
      if (!keepOpen) setMenu(null);
    },
    [animeId, setAnimePref]
  );

  const chooseQuality = useCallback(
    (levelIndex: number) => {
      abrStepDownRef.current.reset();
      const hls = hlsRef.current;
      const found = levelIndex >= 0 ? levels.find((l) => l.index === levelIndex) ?? null : null;
      if (hls && hls.levels && hls.levels.length > 0) {
        const runtimeWin = typeof window !== "undefined" ? (window as unknown as HlsRuntimeWindowLike) : null;
        hls.autoLevelCapping = levelIndex < 0 ? resolveAutoLevelCapping(levels, runtimeWin, governorMaxHeightRef.current) : -1;
        hls.currentLevel = levelIndex;
        pendingQualityHeightRef.current = null;
      } else {
        // User picked a quality from pre-parsed master variants before MANIFEST_PARSED finished.
        pendingQualityHeightRef.current = found && found.height > 0 ? found.height : null;
      }
      setSelectedLevel(levelIndex);
      if (found && found.height > 0) {
        setActiveHeight(found.height);
      }
      setMenu(null);
    },
    [levels]
  );

  const handleLocalSubtitleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || file.size > MAX_LOCAL_SUB_BYTES) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      if (!text.trim()) return;
      const cleanName = file.name.replace(/\.(vtt|srt|ass|ssa)$/i, "").slice(0, 32) || "Custom file";
      if (isAssTrackUrl(file.name) || isAssContent(text)) {
        setCustomSubTrack({ label: cleanName, format: "ass", cues: [], rawText: text });
        setActiveTrackUrl("__local__");
        setMenu(null);
        flashBadge(`Loaded ${cleanName} (ASS)`, "center");
        return;
      }
      const parsed = parseVttCues(text);
      if (!parsed.length) return;
      setCustomSubTrack({ label: cleanName, format: "vtt", cues: parsed });
      setActiveTrackUrl("__local__");
      setMenu(null);
      flashBadge(`Loaded ${cleanName}`, "center");
    };
    reader.readAsText(file);
  };

  const adjustSubtitleOffset = useCallback(
    (delta: number) => {
      const next = clampSubtitleOffset(sessionSubOffsetRef.current + delta, 0);
      setSessionSubOffset(next);
      if (animeId) {
        setAnimePref(animeId, { subtitleOffset: next });
      }
      flashBadge(`Sub sync ${next >= 0 ? "+" : ""}${next.toFixed(2)}s`, "center");
    },
    [animeId, setAnimePref, flashBadge]
  );

  const resetSubtitleOffset = useCallback(() => {
    setSessionSubOffset(0);
    if (animeId) {
      setAnimePref(animeId, { subtitleOffset: 0 });
    }
    flashBadge("Sub sync 0.00s", "center");
  }, [animeId, setAnimePref, flashBadge]);

  const handleMediaSessionPlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    void video.play().catch(() => undefined);
  }, []);

  const handleMediaSessionPause = useCallback(() => {
    videoRef.current?.pause();
  }, []);

  const handleMediaSessionSeekBackward = useCallback(
    (offsetSec: number) => {
      seekBy(-offsetSec);
    },
    [seekBy]
  );

  const handleMediaSessionSeekForward = useCallback(
    (offsetSec: number) => {
      seekBy(offsetSec);
    },
    [seekBy]
  );

  const handleMediaSessionSeekTo = useCallback(
    (timeSec: number) => {
      const video = videoRef.current;
      if (!video) return;
      const limit = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
      const clamped = Math.max(0, Math.min(limit, timeSec));
      video.currentTime = clamped;
      clockStore.setCurrentTime(clamped);
    },
    [clockStore]
  );

  /* Wave C: Bookmark click-to-seek subscriber */
  useEffect(() => {
    return subscribePlayerSeek((timeSec) => {
      const video = videoRef.current;
      if (!video) return;
      const limit = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
      const clamped = Math.max(0, Math.min(limit, timeSec));
      video.currentTime = clamped;
      clockStore.setCurrentTime(clamped);
      flashBadge(`Bookmark ${formatClock(clamped)}`, "center");
    });
  }, [clockStore, flashBadge]);

  /* Wave C: Phone-as-TV Companion Remote incoming command subscriber (lazy-loaded) */
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    void import("@/lib/deviceHandoff")
      .then(({ formatRemoteCommandLabel, subscribeIncomingRemoteCommand }) => {
        if (disposed) return;
        unsubscribe = subscribeIncomingRemoteCommand((cmd) => {
          const video = videoRef.current;
          flashBadge(`Remote · ${formatRemoteCommandLabel(cmd)}`, "center");
          if (cmd.type === "play") {
            if (video && video.paused) void video.play().catch(() => undefined);
          } else if (cmd.type === "pause") {
            if (video && !video.paused) video.pause();
          } else if (cmd.type === "toggle-play") {
            togglePlay();
          } else if (cmd.type === "seek" && typeof cmd.value === "number" && video) {
            const limit = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
            const nextTime = Math.max(0, Math.min(limit, cmd.value));
            video.currentTime = nextTime;
            clockStore.setCurrentTime(nextTime);
          } else if (cmd.type === "seek-delta" && typeof cmd.value === "number") {
            seekBy(cmd.value);
          } else if (cmd.type === "toggle-lang" && hasBothTracks && onSelectLang) {
            onSelectLang(lang === "sub" ? "dub" : "sub");
          } else if (cmd.type === "skip-intro") {
            skipOpening();
          } else if (cmd.type === "skip-outro") {
            if (outro && video) {
              video.currentTime = outro.end;
              clockStore.setCurrentTime(outro.end);
            } else if (onNextEpisode) {
              onNextEpisode();
            }
          } else if (cmd.type === "next-episode") {
            onNextEpisode?.();
          } else if (cmd.type === "prev-episode") {
            onPrevEpisode?.();
          }
        });
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [
    clockStore,
    flashBadge,
    hasBothTracks,
    lang,
    onNextEpisode,
    onPrevEpisode,
    onSelectLang,
    outro,
    seekBy,
    skipOpening,
    togglePlay,
  ]);

  /* Wave C: AirPlay / W3C Remote Playback feature detection (lazy-loaded) */
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let disposed = false;
    let stopWatch: (() => void) | null = null;
    void import("@/lib/remotePlayback")
      .then(({ getRemotePlaybackCapability, watchRemotePlaybackAvailability }) => {
        if (disposed) return;
        const cap = getRemotePlaybackCapability(video);
        setRemotePlaybackCap(cap);
        if (!cap.supported) return;
        stopWatch = watchRemotePlaybackAvailability(video, (available) => {
          if (!disposed) setRemoteDeviceAvailable(available);
        });
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      stopWatch?.();
    };
  }, [playlist]);

  const handlePromptRemotePlayback = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    void import("@/lib/remotePlayback")
      .then(({ promptRemotePlayback }) => promptRemotePlayback(video))
      .then((res) => {
        if (!res.ok) {
          flashBadge(res.reason || "No cast devices available", "center");
        }
      })
      .catch(() => undefined);
  }, [flashBadge]);

  /* Wave C: Live Subtitle Auto-Translation with IndexedDB cache (lazy-loaded) */
  const handleAutoTranslateSubs = useCallback(
    (langCode: string) => {
      const sourceCues = originalCuesRef.current.length > 0 ? originalCuesRef.current : cues;
      if (!sourceCues.length) {
        flashBadge("No subtitles loaded to translate", "center");
        return;
      }
      setAutoTranslateLang(langCode);
      setAutoTranslateNotice(null);
      setTranslatingSubs(true);
      void import("@/lib/subtitleTranslate")
        .then(async ({ resolveSubtitleTranslationFeedback, translateSubtitlesWithCache }) => {
          const result = await translateSubtitlesWithCache({
            episodeId: episodeKey || `${animeId}:${episodeNumber ?? 1}`,
            targetLang: langCode,
            cues: sourceCues,
          });
          if (!isMountedRef.current) return;
          const feedback = resolveSubtitleTranslationFeedback(langCode, result);
          if (feedback.applied) {
            setCues(result.cues);
          } else {
            setAutoTranslateLang(null);
            if (originalCuesRef.current.length > 0) {
              setCues(originalCuesRef.current);
            }
          }
          setAutoTranslateNotice(feedback.notice);
          flashBadge(feedback.badge, "center");
        })
        .catch(() => {
          if (isMountedRef.current) {
            setAutoTranslateLang(null);
            setAutoTranslateNotice("Subtitle translation unavailable");
            flashBadge("Subtitle translation unavailable", "center");
          }
        })
        .finally(() => {
          if (isMountedRef.current) setTranslatingSubs(false);
        });
    },
    [animeId, cues, episodeKey, episodeNumber, flashBadge]
  );

  const handleResetTranslatedSubs = useCallback(() => {
    setAutoTranslateLang(null);
    setAutoTranslateNotice(null);
    if (originalCuesRef.current.length > 0) {
      setCues(originalCuesRef.current);
    }
    flashBadge("Restored original subtitles", "center");
  }, [flashBadge]);

  /* Wave C / Phase 5: Android-only External Player (MPV / VLC / MX Pro) with return-position writeback (lazy-loaded) */
  const handleOpenExternalPlayer = useCallback(
    (
      pkg?:
        | "is.xyz.mpv"
        | "org.videolan.vlc"
        | "com.mxtech.videoplayer.pro"
        | "com.mxtech.videoplayer.ad"
        | ""
    ) => {
      if (!playlist) return;
      const video = videoRef.current;
      const currentPosMs = video && Number.isFinite(video.currentTime) ? Math.floor(video.currentTime * 1000) : 0;
      const activeSub =
        activeTrackUrl && activeTrackUrl !== "off" && activeTrackUrl !== "__local__"
          ? activeTrackUrl
          : undefined;
      void import("@/lib/androidNativePolish")
        .then(({ openInExternalAndroidPlayer }) =>
          openInExternalAndroidPlayer({
            url: playlist,
            title,
            subtitleUrl: activeSub,
            preferredPackage: pkg ?? "",
            positionMs: currentPosMs,
            returnResult: true,
          })
        )
        .then((res) => {
        if (!res.ok) {
          flashBadge(res.reason || "External player unavailable", "center");
          return;
        }
        if (typeof res.returnedPositionMs === "number" && res.returnedPositionMs > 0) {
          const returnedSec = res.returnedPositionMs / 1000;
          if (videoRef.current && Number.isFinite(returnedSec)) {
            videoRef.current.currentTime = returnedSec;
            clockStore.setCurrentTime(returnedSec);
          }
          onProgress?.(returnedSec, duration);
          flashBadge("Synced progress from external player", "center");
        }
      });
    },
    [activeTrackUrl, clockStore, duration, flashBadge, onProgress, playlist, title]
  );

  const handleLaunchNativeAndroidPlayer = useCallback(() => {
    if (!playlist) return;
    const video = videoRef.current;
    const startPositionSec =
      video && Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : 0;
    if (video && !video.paused) {
      video.pause();
    }
    const resolvedUrl = playlist.startsWith("/") ? apiUrl(playlist) : playlist;
    void import("@/lib/nativeAndroidPlayer")
      .then(({ launchNativeAndroidPlayer }) =>
        launchNativeAndroidPlayer({
          url: resolvedUrl,
          title,
          startPositionSec,
          preset: anime4kPreset || DEFAULT_ANIME4K_PRESET,
        })
      )
      .then((res) => {
        if (res.positionSec > 0 && videoRef.current && Number.isFinite(res.positionSec)) {
          videoRef.current.currentTime = res.positionSec;
          clockStore.setCurrentTime(res.positionSec);
        }
        if (res.positionSec > 0) {
          onProgress?.(res.positionSec, res.durationSec > 0 ? res.durationSec : duration);
          flashBadge("Synced progress from native player", "center");
        }
        if (res.completed) {
          onEnded();
        }
      })
      .catch(() => {
        flashBadge("Native zero-copy player unavailable", "center");
      });
  }, [anime4kPreset, clockStore, duration, flashBadge, onEnded, onProgress, playlist, title]);

  useMediaSession({
    clockStore,
    videoRef,
    title,
    subtitleMeta: audioOnlyMode ? "Audio-Only Mode" : subtitleMeta,
    poster,
    banner,
    playing,
    duration,
    playbackRate: holdBoost ? 2 : speed,
    hasPrev,
    hasNext,
    onPlay: handleMediaSessionPlay,
    onPause: handleMediaSessionPause,
    onSeekBackward: handleMediaSessionSeekBackward,
    onSeekForward: handleMediaSessionSeekForward,
    onSeekTo: handleMediaSessionSeekTo,
    onPrevEpisode,
    onNextEpisode,
  });

  const handleFullscreen = useCallback(() => {
    if (onToggleFullscreen) {
      onToggleFullscreen();
      return;
    }
    const el = containerRef.current;
    if (!el) return;
    if (fullscreenElement()) {
      void exitFullscreen();
    } else {
      void requestFullscreen(el);
    }
  }, [onToggleFullscreen]);

  /* Lightweight requestVideoFrameCallback FPS estimator for accurate ±1 frame stepping */
  useEffect(() => {
    estimatedFrameDurationRef.current = null;
    const video = videoRef.current as VideoWithFrameCallback | null;
    if (!video || typeof video.requestVideoFrameCallback !== "function") return;

    let active = true;
    let frameHandle: number | null = null;
    let lastMediaTime: number | null = null;
    let lastPresentedFrames: number | null = null;
    let sampleCount = 0;
    const MAX_FPS_SAMPLES = 20;

    const onFrame = (_now: DOMHighResTimeStamp, metadata: VideoFrameMetadataLike) => {
      if (!active) return;
      if (typeof metadata.mediaTime === "number" && Number.isFinite(metadata.mediaTime)) {
        if (lastMediaTime !== null) {
          const deltaTime = metadata.mediaTime - lastMediaTime;
          const frameCount =
            typeof metadata.presentedFrames === "number" && lastPresentedFrames !== null
              ? Math.max(1, metadata.presentedFrames - lastPresentedFrames)
              : 1;
          estimatedFrameDurationRef.current = updateEstimatedFrameDuration(
            estimatedFrameDurationRef.current,
            deltaTime,
            frameCount
          );
          sampleCount += 1;
        }
        lastMediaTime = metadata.mediaTime;
        lastPresentedFrames =
          typeof metadata.presentedFrames === "number" ? metadata.presentedFrames : null;
      }
      if (sampleCount >= MAX_FPS_SAMPLES) {
        frameHandle = null;
        return;
      }
      frameHandle = video.requestVideoFrameCallback?.(onFrame) ?? null;
    };

    frameHandle = video.requestVideoFrameCallback(onFrame);
    return () => {
      active = false;
      if (frameHandle !== null && typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(frameHandle);
      }
    };
  }, [playlist, activeSlot]);

  const stepFrame = useCallback(
    (direction: -1 | 1) => {
      const video = videoRef.current;
      if (!video) return;
      if (!video.paused) video.pause();
      const limit = Number.isFinite(video.duration) ? video.duration : Infinity;
      const step = resolveFrameStepSeconds(estimatedFrameDurationRef.current);
      video.currentTime = Math.max(0, Math.min(limit, video.currentTime + direction * step));
      clockStore.setCurrentTime(video.currentTime);
      flashBadge(direction > 0 ? "+1 frame" : "−1 frame", direction > 0 ? "right" : "left");
    },
    [flashBadge, clockStore]
  );

  const cycleAbLoop = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const now = video.currentTime;
    setAbLoop((prev) => {
      if (prev.a === null) {
        flashBadge(`Loop A set (${formatClock(now)})`, "center");
        return { a: now, b: null };
      }
      if (prev.b === null) {
        const a = Math.min(prev.a, now);
        const b = Math.max(prev.a, now);
        if (b - a < 0.5) {
          flashBadge("Set point B at least 0.5s after A", "center");
          return prev;
        }
        flashBadge(`Loop ${formatClock(a)} – ${formatClock(b)}`, "center");
        video.currentTime = a;
        recordLocalHype("ab-loop");
        return { a, b };
      }
      flashBadge("Loop cleared", "center");
      return { a: null, b: null };
    });
  }, [flashBadge, recordLocalHype]);

  const clearAbLoop = useCallback(() => {
    setAbLoop({ a: null, b: null });
    flashBadge("Loop cleared", "center");
  }, [flashBadge]);

  const handleToggleScreenshotBurnSubs = useCallback(() => {
    setScreenshotBurnSubs((v) => !v);
  }, []);

  /* 1-Tap & Shift+S Frame Screenshot capture (lazy-loaded, with optional subtitle burn-in & clipboard copy) */
  const captureScreenshot = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) {
      flashBadge("Wait for video frame", "center");
      return;
    }
    recordLocalHype("screenshot");
    void import("@/lib/playerScreenshot")
      .then(({ captureVideoScreenshot }) => {
        if (!isMountedRef.current) return;
        const { anime4kCanvas, assCanvas } = findCompositorCanvases();
        captureVideoScreenshot(video, title, flashBadge, () => isMountedRef.current, {
          burnSubtitles: screenshotBurnSubs && activeTrackUrl !== "off" && (cues.length > 0 || Boolean(assCanvas)),
          cues,
          subtitlesPrefs,
          anime4kCanvas,
          captureAnime4KFrame: () => anime4kCaptureFrameRef.current?.() ?? null,
          assCanvas,
        });
      })
      .catch(() => {
        if (isMountedRef.current) {
          flashBadge("Screenshot failed", "center");
        }
      });
  }, [title, flashBadge, screenshotBurnSubs, activeTrackUrl, cues, subtitlesPrefs]);

  /* Full YouTube Keyboard Shortcuts */
  useEffect(() => {
    const endSpaceHoldBoost = (toggleIfNotBoosted: boolean) => {
      if (!spaceKeyDownRef.current) return;
      spaceKeyDownRef.current = false;
      if (holdTimerRef.current) {
        window.clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      if (holdActiveRef.current) {
        holdActiveRef.current = false;
        if (videoRef.current) videoRef.current.playbackRate = preHoldSpeedRef.current;
        setHoldBoost(false);
      } else if (toggleIfNotBoosted) {
        togglePlay();
        revealControls();
      }
    };

    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable=true], dialog[open]")) return;
      const key = event.key.toLowerCase();

      if (key === "escape" && !locked) {
        if (contextMenu) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setContextMenu(null);
          return;
        }
        if (showShortcuts) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setShowShortcuts(false);
          return;
        }
        if (watchPartyOpen) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setWatchPartyOpen(false);
          return;
        }
        if (quoteCardOpen) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setQuoteCardOpen(false);
          return;
        }
        if (companionRemoteOpen) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setCompanionRemoteOpen(false);
          return;
        }
        if (menu !== null) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setMenu(null);
          return;
        }
        return;
      }

      if (locked) {
        if (event.shiftKey && key === "l") {
          event.preventDefault();
          setLocked(false);
          revealControls();
          flashBadge("Controls unlocked", "center");
          return;
        }
        if (key === "shift" || key === "tab") return;
        event.preventDefault();
        showLockHint(2600);
        return;
      }

      if (
        (key === " " || key === "enter") &&
        target?.closest('button, a[href], [role="button"], [role="menuitem"], [role="menuitemcheckbox"]')
      ) {
        return;
      }

      if (
        target?.closest('[role="slider"]') &&
        (key === "arrowleft" ||
          key === "arrowright" ||
          key === "arrowup" ||
          key === "arrowdown" ||
          key === "home" ||
          key === "end" ||
          key === "pageup" ||
          key === "pagedown")
      ) {
        return;
      }

      if (event.shiftKey && key === "n" && hasNext && onNextEpisode) {
        event.preventDefault();
        onNextEpisode();
        return;
      }
      if (event.shiftKey && key === "p" && hasPrev && onPrevEpisode) {
        event.preventDefault();
        onPrevEpisode();
        return;
      }
      if (event.shiftKey && key === "s") {
        event.preventDefault();
        captureScreenshot();
        return;
      }

      const frameOrSpeed = resolveFrameOrSpeedShortcut(event);
      if (frameOrSpeed === "frame-next") {
        event.preventDefault();
        stepFrame(1);
        return;
      }
      if (frameOrSpeed === "frame-prev") {
        event.preventDefault();
        stepFrame(-1);
        return;
      }
      if (frameOrSpeed === "speed-up") {
        event.preventDefault();
        const idx = SPEED_STEPS.findIndex((s) => s > speed + 0.01);
        if (idx >= 0) {
          chooseSpeed(SPEED_STEPS[idx]);
          flashBadge(`${SPEED_STEPS[idx]}×`, "center");
        }
        return;
      }
      if (frameOrSpeed === "speed-down") {
        event.preventDefault();
        let prevIdx = -1;
        for (let i = SPEED_STEPS.length - 1; i >= 0; i--) {
          if (SPEED_STEPS[i] < speed - 0.01) {
            prevIdx = i;
            break;
          }
        }
        if (prevIdx >= 0) {
          chooseSpeed(SPEED_STEPS[prevIdx]);
          flashBadge(`${SPEED_STEPS[prevIdx]}×`, "center");
        }
        return;
      }

      if (key === " ") {
        event.preventDefault();
        if (event.repeat) return;
        const video = videoRef.current;
        if (video && !video.paused && video.playbackRate < 2 - 0.01 && !isCoarsePointer()) {
          spaceKeyDownRef.current = true;
          if (holdTimerRef.current) window.clearTimeout(holdTimerRef.current);
          holdTimerRef.current = window.setTimeout(() => {
            holdTimerRef.current = null;
            const currentVideo = videoRef.current;
            if (!currentVideo || currentVideo.paused || !spaceKeyDownRef.current) return;
            holdActiveRef.current = true;
            preHoldSpeedRef.current = currentVideo.playbackRate;
            currentVideo.playbackRate = 2;
            setHoldBoost(true);
          }, 450);
          return;
        }
        togglePlay();
        revealControls();
      } else if (key === "k") {
        event.preventDefault();
        togglePlay();
        revealControls();
      } else if (key === "arrowright") {
        event.preventDefault();
        seekBy(playbackPrefs.seekStep);
      } else if (key === "arrowleft") {
        event.preventDefault();
        seekBy(-playbackPrefs.seekStep);
      } else if (key === "l") {
        event.preventDefault();
        seekBy(10);
        flashRipple("right", 10);
      } else if (key === "j") {
        event.preventDefault();
        seekBy(-10);
        flashRipple("left", 10);
      } else if (key === "home") {
        event.preventDefault();
        seekToRatio(0);
        flashBadge("Start (0:00)", "center");
      } else if (key === "end") {
        event.preventDefault();
        seekToRatio(0.995);
        flashBadge("End", "center");
      } else if (key === "s") {
        event.preventDefault();
        skipOpening();
      } else if (key === "arrowup") {
        event.preventDefault();
        changeVolume((videoRef.current?.volume ?? 1) + 0.05, true);
        revealControls();
      } else if (key === "arrowdown") {
        event.preventDefault();
        changeVolume((videoRef.current?.volume ?? 1) - 0.05, true);
        revealControls();
      } else if (key === "m") {
        event.preventDefault();
        toggleMute();
        revealControls();
      } else if (key === "f") {
        event.preventDefault();
        handleFullscreen();
      } else if (key === "t" && onToggleTheater) {
        event.preventDefault();
        onToggleTheater();
        flashBadge(isTheater ? "Default view" : "Theater mode", "center");
      } else if (key === "i" && onToggleMiniplayer) {
        event.preventDefault();
        onToggleMiniplayer();
        flashBadge(isMiniplayer ? "Expanded player" : "Miniplayer", "center");
      } else if (key === "u") {
        event.preventDefault();
        const nextPreset = handleCycleHyperResPreset();
        const label = ANIME4K_PRESET_CONFIGS[nextPreset]?.label ?? nextPreset;
        flashBadge(`HyperRes-2×: ${label}`, "center");
        revealControls();
      } else if (key === "c") {
        event.preventDefault();
        if (anime4kPreset !== "off" && !audioOnlyMode) {
          setAnime4kSplit((prev) => {
            const next = prev > 0 ? 0 : 0.5;
            flashBadge(next > 0 ? "Split Compare 50/50" : "Full HyperRes-2×", "center");
            return next;
          });
          revealControls();
        } else if (safeTracks.length || customSubTrack) {
          setActiveTrackUrl((prev) =>
            prev === "off"
              ? customSubTrack
                ? "__local__"
                : pickSubtitleTrack(safeTracks, lang)?.url ?? safeTracks[0].url
              : "off"
          );
          flashBadge(activeTrackUrl === "off" ? "Subtitles on" : "Subtitles off", "center");
        }
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        const nextSize = Math.min(200, subtitlesPrefs.size + 10);
        setSubtitlesPrefs({ size: nextSize });
        flashBadge(`Captions ${nextSize}%`, "center");
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        const nextSize = Math.max(75, subtitlesPrefs.size - 10);
        setSubtitlesPrefs({ size: nextSize });
        flashBadge(`Captions ${nextSize}%`, "center");
      } else if (event.key === "[" || key === "g") {
        event.preventDefault();
        adjustSubtitleOffset(-0.05);
      } else if (event.key === "]" || key === "h") {
        event.preventDefault();
        adjustSubtitleOffset(0.05);
      } else if (event.key === "\\") {
        event.preventDefault();
        resetSubtitleOffset();
      } else if (key === "a") {
        event.preventDefault();
        cycleAbLoop();
      } else if (event.key === "?") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setShowShortcuts((v) => !v);
      } else if (/^[0-9]$/.test(key)) {
        event.preventDefault();
        seekToRatio(Number(key) / 10);
        revealControls();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === " ") {
        endSpaceHoldBoost(true);
      }
    };

    const onWindowBlur = () => {
      endSpaceHoldBoost(false);
    };

    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
      endSpaceHoldBoost(false);
    };
  }, [
    locked,
    showLockHint,
    togglePlay,
    seekBy,
    skipOpening,
    captureScreenshot,
    changeVolume,
    toggleMute,
    handleFullscreen,
    onToggleTheater,
    isTheater,
    onToggleMiniplayer,
    isMiniplayer,
    hasNext,
    onNextEpisode,
    hasPrev,
    onPrevEpisode,
    chooseSpeed,
    seekToRatio,
    stepFrame,
    cycleAbLoop,
    revealControls,
    flashBadge,
    flashRipple,
    playbackPrefs.seekStep,
    subtitlesPrefs.size,
    setSubtitlesPrefs,
    adjustSubtitleOffset,
    resetSubtitleOffset,
    safeTracks,
    customSubTrack,
    lang,
    activeTrackUrl,
    anime4kPreset,
    audioOnlyMode,
    handleCycleHyperResPreset,
    speed,
    menu,
    contextMenu,
    showShortcuts,
    watchPartyOpen,
    quoteCardOpen,
    companionRemoteOpen,
  ]);

  /* Shared Singleton Web Audio pipeline for Audio Boost (upstream of 2x -1.0 dBTP limiter), Stable Volume, Mastering, & Fingerprint Skip */
  const ensureAudioPipeline = useCallback(() => {
    const video = videoRef.current;
    if (!video) return false;
    if (!canAttachWebAudio(video)) return false;
    const managed = audioPipelineManager.acquire(video);
    if (!managed) return false;
    audioCtxRef.current = managed.ctx;
    audioSourceNodeRef.current = managed.source;
    compressorNodeRef.current = managed.stableCompressor;
    gainNodeRef.current = managed.boostGain;
    masteringChainRef.current = managed.masteringChain;
    return true;
  }, []);

  const handleAudioBoost = useCallback(
    (boost: 1 | 1.5 | 2) => {
      try {
        const video = videoRef.current;
        if (boost > 1 || gainNodeRef.current) {
          if (!ensureAudioPipeline() || !video) {
            setAudioBoost(1);
            flashBadge("Audio boost unavailable on this stream", "center");
            return;
          }
          audioPipelineManager.setVolumeBoost(video, boost);
        }
        setAudioBoost(boost);
        flashBadge(`Audio ${Math.round(boost * 100)}%`, "center");
      } catch {
        setAudioBoost(1);
        flashBadge("Audio boost unavailable on this stream", "center");
      }
    },
    [ensureAudioPipeline, flashBadge]
  );

  const toggleStableVolume = useCallback(() => {
    const next = !stableVolume;
    try {
      const video = videoRef.current;
      if (next || compressorNodeRef.current) {
        if (!ensureAudioPipeline() || !video) {
          setStableVolume(false);
          flashBadge("Stable Volume unavailable on this stream", "center");
          return;
        }
        audioPipelineManager.setStableVolume(video, next);
      }
      setStableVolume(next);
      flashBadge(next ? "Stable Volume on" : "Stable Volume off", "center");
    } catch {
      setStableVolume(false);
      flashBadge("Stable Volume unavailable on this stream", "center");
    }
  }, [stableVolume, ensureAudioPipeline, flashBadge]);

  /* Lazy-loaded Anime Mastering Audio Suite (Dialogue Clarity EQ, Late-Night Limiter, Spatial Crossfeed) */
  const applyMasteringSettings = useCallback(
    async (nextPrefs: AudioMasteringPrefs, showErrorBadge: boolean) => {
      const anyActive =
        nextPrefs.dialogueClarity ||
        nextPrefs.lateNightLimiter ||
        nextPrefs.spatialCrossfeed ||
        Boolean((nextPrefs as { camCleanup?: boolean }).camCleanup) ||
        Boolean((nextPrefs as { ebuR128Normalize?: boolean }).ebuR128Normalize);
      if (!anyActive && !masteringChainRef.current) return true;
      const video = videoRef.current;
      if (!video || !ensureAudioPipeline()) {
        if (showErrorBadge) flashBadge("Audio mastering unavailable on this stream", "center");
        return false;
      }
      try {
        const { createAudioMasteringChain } = await import("@/lib/audioMastering");
        if (!isMountedRef.current) return false;
        const ok = audioPipelineManager.attachMasteringChain(video, createAudioMasteringChain, nextPrefs);
        if (!ok) {
          if (showErrorBadge) flashBadge("Audio mastering unavailable on this stream", "center");
          return false;
        }
        masteringChainRef.current = audioPipelineManager.get(video)?.masteringChain ?? null;
        return true;
      } catch {
        if (showErrorBadge) flashBadge("Audio mastering unavailable on this stream", "center");
        return false;
      }
    },
    [ensureAudioPipeline, flashBadge]
  );

  const handleToggleAudioMastering = useCallback(
    (key: keyof AudioMasteringPrefs) => {
      const nextVal = !audioPrefs[key];
      const nextPrefs: AudioMasteringPrefs = { ...audioPrefs, [key]: nextVal };
      const labels: Record<keyof AudioMasteringPrefs, string> = {
        dialogueClarity: "Dialogue Clarity EQ",
        lateNightLimiter: "Late-Night Limiter",
        spatialCrossfeed: "Headphone Crossfeed",
      };
      void applyMasteringSettings(nextPrefs, true).then((ok) => {
        if (!isMountedRef.current) return;
        if (ok) {
          if (animeId) {
            setAnimePref(animeId, { audio: { [key]: nextVal } });
          } else {
            setAudioPrefs({ [key]: nextVal });
          }
          flashBadge(`${labels[key]} ${nextVal ? "on" : "off"}`, "center");
        }
      });
    },
    [audioPrefs, applyMasteringSettings, animeId, setAnimePref, setAudioPrefs, flashBadge]
  );

  /* Apply persisted mastering preferences automatically after a user gesture (only if enabled & CORS-safe) */
  useEffect(() => {
    if (!playing) return;
    if (!audioPrefs.dialogueClarity && !audioPrefs.lateNightLimiter && !audioPrefs.spatialCrossfeed) {
      return;
    }
    const video = videoRef.current;
    if (!video || !canAttachWebAudio(video)) return;
    const existingCtxRunning = audioPipelineManager.get(video)?.ctx.state === "running";
    if (!hasUserGesture && !existingCtxRunning) return;
    void applyMasteringSettings(audioPrefs, false);
  }, [playing, hasUserGesture, audioPrefs, applyMasteringSettings, activeSlot]);

  const toggleLoopVideo = useCallback(() => {
    setLoopVideo((prev) => {
      const next = !prev;
      if (videoRef.current) videoRef.current.loop = next;
      flashBadge(next ? "Loop video on" : "Loop video off", "center");
      return next;
    });
  }, [flashBadge]);

  const chooseAudioTrack = useCallback(
    (trackId: number) => {
      const hls = hlsRef.current;
      if (hls) {
        hls.audioTrack = trackId;
        setActiveAudioTrack(trackId);
        const label = audioTracks.find((t) => t.id === trackId)?.label;
        if (label) flashBadge(`Audio: ${label}`, "center");
        setMenu(null);
        return;
      }
      const video = videoRef.current as
        | (HTMLVideoElement & { audioTracks?: NativeAudioTrackListLike })
        | null;
      const nativeTracks = video?.audioTracks;
      if (nativeTracks && nativeTracks.length > 0) {
        for (let i = 0; i < nativeTracks.length; i += 1) {
          if (nativeTracks[i]) {
            nativeTracks[i].enabled = i === trackId;
          }
        }
        setActiveAudioTrack(trackId);
        const label = audioTracks.find((t) => t.id === trackId)?.label;
        if (label) flashBadge(`Audio: ${label}`, "center");
        setMenu(null);
      }
    },
    [audioTracks, flashBadge]
  );

  const copyShareUrl = useCallback(
    async (withCurrentTime: boolean) => {
      const sec = videoRef.current?.currentTime ?? 0;
      const url = buildTimestampedWatchUrl(
        window.location.href,
        withCurrentTime ? sec : undefined
      );
      try {
        await navigator.clipboard.writeText(url);
        flashBadge(
          withCurrentTime
            ? `Copied link at ${formatClock(sec)}`
            : "Episode link copied",
          "center"
        );
      } catch {
        flashBadge("Copy blocked by browser", "center");
      }
      setContextMenu(null);
    },
    [flashBadge]
  );

  useEffect(() => {
    isMountedRef.current = true;
    const slotARef = slotAVideoRef;
    const slotBRef = slotBVideoRef;
    const mountedSet = mountedVideoElementsRef.current;
    return () => {
      isMountedRef.current = false;
      const timerRefs = [
        hideTimerRef,
        leaveTimerRef,
        seekFeedbackTimerRef,
        bezelTimerRef,
        rippleTimerRef,
        tapTimerRef,
        desktopClickTimerRef,
        holdTimerRef,
        lockHintTimerRef,
        autoSkipUndoTimerRef,
      ];
      desktopClickCoordRef.current?.cancel();
      desktopClickCoordRef.current = null;
      touchSeekCoalescerRef.current?.cancel();
      touchSeekCoalescerRef.current = null;
      for (const ref of timerRefs) {
        if (ref.current !== null) {
          window.clearTimeout(ref.current);
          ref.current = null;
        }
      }
      const mountedVideos = Array.from(
        new Set([
          ...mountedSet,
          ...(slotARef.current ? [slotARef.current] : []),
          ...(slotBRef.current ? [slotBRef.current] : []),
        ])
      );
      mountedSet.clear();
      if (mountedVideos.length > 0) {
        for (const mountedVideo of mountedVideos) {
          if (
            typeof document !== "undefined" &&
            mountedVideo &&
            document.pictureInPictureElement === mountedVideo &&
            typeof document.exitPictureInPicture === "function"
          ) {
            try {
              void Promise.resolve(document.exitPictureInPicture()).catch(() => undefined);
            } catch {
              /* ignore browser rejection */
            }
          }
          audioPipelineManager.detachMasteringChain(mountedVideo);
          void audioPipelineManager.suspend(mountedVideo);
        }
      } else if (masteringChainRef.current) {
        masteringChainRef.current.dispose();
      }
      masteringChainRef.current = null;
      audioSourceNodeRef.current = null;
      compressorNodeRef.current = null;
      gainNodeRef.current = null;
      audioCtxRef.current = null;
    };
  }, []);

  /* Sleep Timer countdown & auto-pause */
  const handleSleepTimer = useCallback(
    (opt: SleepTimerOption) => {
      setSleepTimer(opt);
      if (opt === "off") {
        setSleepEndsAt(null);
        flashBadge("Sleep timer off", "center");
      } else if (opt === "ep") {
        setSleepEndsAt(null);
        flashBadge("Stops at episode end", "center");
      } else {
        setSleepEndsAt(Date.now() + opt * 60_000);
        flashBadge(`Sleep in ${opt} min`, "center");
      }
    },
    [flashBadge]
  );

  useEffect(() => {
    if (!sleepEndsAt) return;
    const remainingMs = Math.max(0, sleepEndsAt - Date.now());
    const id = window.setTimeout(() => {
      videoRef.current?.pause();
      setSleepTimer("off");
      setSleepEndsAt(null);
      flashBadge("Sleep timer paused video", "center");
    }, remainingMs);
    return () => window.clearTimeout(id);
  }, [sleepEndsAt, flashBadge]);

  /* Unmount blurred startup cinema backdrop after its opacity fade completes */
  useEffect(() => {
    if (!hasFirstFrame) {
      setBackdropMounted(true);
      return;
    }
    const id = window.setTimeout(() => {
      setBackdropMounted(false);
    }, 520);
    return () => window.clearTimeout(id);
  }, [hasFirstFrame]);

  const updateSwipeHud = useCallback(
    (hud: { kind: "brightness" | "volume"; pct: number } | null) => {
      swipeHudStore.set(hud);
    },
    [swipeHudStore]
  );
  /* Press & Hold to temporarily boost to 2× speed + Touch Vertical Brightness/Volume Swipe */
  const handleStagePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    lastPointerTypeRef.current = event.pointerType || "mouse";
    if (locked || hasBlockingOverlay) return;

    if (event.pointerType === "touch") {
      const rect = event.currentTarget.getBoundingClientRect();
      const rotated = isRotatedLandscapeElement(event.currentTarget);
      const relX = visualHorizontalRatio(event.clientX, event.clientY, rect, rotated);
      const side: "left" | "right" | null = relX < 0.35 ? "left" : relX > 0.65 ? "right" : null;
      swipeStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        side,
        startVal: side === "left" ? brightness : (videoRef.current?.volume ?? volume),
        active: false,
        captured: false,
        target: event.currentTarget,
      };
    }

    if (!playing) return;
    if (holdTimerRef.current) window.clearTimeout(holdTimerRef.current);
    holdTimerRef.current = window.setTimeout(() => {
      const video = videoRef.current;
      if (!video || video.paused || swipeStateRef.current?.active) return;
      holdActiveRef.current = true;
      suppressNextClickRef.current = true;
      preHoldSpeedRef.current = video.playbackRate;
      video.playbackRate = 2;
      setHoldBoost(true);
    }, 450);
  };

  const handleStagePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const swipe = swipeStateRef.current;
    if (!swipe || swipe.pointerId !== event.pointerId || !swipe.side) return;
    const rotated = isRotatedLandscapeElement(event.currentTarget);
    const { dx, dy } = visualPointerDelta(
      swipe.startX,
      swipe.startY,
      event.clientX,
      event.clientY,
      rotated
    );
    if (!swipe.active) {
      if (Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        swipe.active = true;
        suppressNextClickRef.current = true;
        if (swipe.side === "right") {
          volumeDragActiveRef.current = true;
        }
        if (holdTimerRef.current) {
          window.clearTimeout(holdTimerRef.current);
          holdTimerRef.current = null;
        }
        if (safeSetPointerCapture(event.currentTarget, event.pointerId)) {
          swipe.captured = true;
          swipe.target = event.currentTarget;
        }
      } else {
        return;
      }
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const delta = dy / Math.max(140, visualRectHeight(rect, rotated) * 0.72);
    if (swipe.side === "left") {
      const nextB = Math.max(0.45, Math.min(1.3, swipe.startVal + delta));
      swipe.currentVal = nextB;
      if (videoRef.current) {
        videoRef.current.style.filter =
          buildVideoFilter(nextB, colorProfileRef.current, flashAttenuationRef.current) ?? "";
      }
      updateSwipeHud({ kind: "brightness", pct: Math.round(((nextB - 0.45) / 0.85) * 100) });
    } else {
      volumeDragActiveRef.current = true;
      const nextV = Math.max(0, Math.min(1, swipe.startVal + delta));
      swipe.currentVal = nextV;
      changeVolume(nextV, false);
      updateSwipeHud({ kind: "volume", pct: Math.round(nextV * 100) });
    }
  };

  const endHoldBoost = useCallback(
    (event?: React.PointerEvent<HTMLDivElement>) => {
      if (holdTimerRef.current) {
        window.clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      if (holdActiveRef.current) {
        holdActiveRef.current = false;
        if (videoRef.current) videoRef.current.playbackRate = preHoldSpeedRef.current;
        setHoldBoost(false);
      }
      if (swipeStateRef.current) {
        const { pointerId, captured, target, active, side, currentVal } = swipeStateRef.current;
        const captureTarget = event?.currentTarget ?? target;
        if (captureTarget && (captured || safeHasPointerCapture(captureTarget, pointerId))) {
          safeReleasePointerCapture(captureTarget, pointerId);
        }
        swipeStateRef.current = null;
        updateSwipeHud(null);
        if (active && side === "left" && typeof currentVal === "number") {
          setBrightness(currentVal);
          if (videoRef.current) {
            videoRef.current.style.filter =
              buildVideoFilter(currentVal, colorProfileRef.current, flashAttenuationRef.current) ?? "";
          }
        } else if (active && side === "right") {
          commitVolumeDrag();
        }
      }
    },
    [commitVolumeDrag, updateSwipeHud]
  );

  /* Ensure cancelled gestures or focus loss never leave swipe HUD or drag refs stuck */
  useEffect(() => {
    const finalizeActiveGestures = () => {
      if (swipeStateRef.current || holdActiveRef.current || holdTimerRef.current) {
        endHoldBoost();
      }
      if (volumeDragActiveRef.current) {
        commitVolumeDrag();
      }
    };
    window.addEventListener("pointerup", finalizeActiveGestures);
    window.addEventListener("pointercancel", finalizeActiveGestures);
    window.addEventListener("blur", finalizeActiveGestures);
    return () => {
      window.removeEventListener("pointerup", finalizeActiveGestures);
      window.removeEventListener("pointercancel", finalizeActiveGestures);
      window.removeEventListener("blur", finalizeActiveGestures);
    };
  }, [endHoldBoost, commitVolumeDrag]);

  const handleStagePointerLeave = (event: React.PointerEvent<HTMLDivElement>) => {
    const swipe = swipeStateRef.current;
    if (
      swipe &&
      swipe.active &&
      swipe.pointerId === event.pointerId &&
      (swipe.captured || safeHasPointerCapture(event.currentTarget, event.pointerId))
    ) {
      return;
    }
    endHoldBoost(event);
  };

  /* Stage click & cumulative YouTube double-tap ripple seek gestures */
  const handleStageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (contextMenu) {
      setContextMenu(null);
      return;
    }
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (locked) {
      showLockHint(1800);
      return;
    }
    if (menu !== null || watchPartyOpen) {
      setMenu(null);
      setWatchPartyOpen(false);
      revealControls();
      return;
    }

    const rect = event.currentTarget.getBoundingClientRect();
    const rotated = isRotatedLandscapeElement(event.currentTarget);
    const relX = visualHorizontalRatio(event.clientX, event.clientY, rect, rotated);
    const side: "left" | "center" | "right" = relX < 0.3 ? "left" : relX > 0.7 ? "right" : "center";
    const now = Date.now();
    const isTouch =
      lastPointerTypeRef.current === "touch" ||
      event.detail === 0 ||
      rotated ||
      (typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches);

    if (!isTouch) {
      desktopClickHandlersRef.current = {
        onFullscreen: handleFullscreen,
        onReveal: revealControls,
        onFlashBezel: flashBezel,
        onSyncParty: (timeSec, isNowPlaying) => broadcastPartyEvent("sync", timeSec, isNowPlaying),
      };
      if (!desktopClickCoordRef.current) {
        desktopClickCoordRef.current = createDesktopClickCoordinator({
          isPaused: () => videoRef.current?.paused ?? true,
          setPaused: (shouldPause, opts) => {
            const video = videoRef.current;
            if (!video) return;
            if (shouldPause) {
              if (!opts.silent) desktopClickHandlersRef.current.onFlashBezel("pause");
              video.pause();
              setPlaying(false);
              desktopClickHandlersRef.current.onSyncParty(video.currentTime, false);
            } else {
              if (!opts.silent) desktopClickHandlersRef.current.onFlashBezel("play");
              void video.play().catch(() => undefined);
              desktopClickHandlersRef.current.onSyncParty(video.currentTime, true);
            }
          },
          onFullscreen: () => {
            desktopClickHandlersRef.current.onFullscreen();
          },
          onSingleClickConfirmed: () => {
            desktopClickHandlersRef.current.onReveal();
          },
        });
      }
      desktopClickCoordRef.current.handleClick();
      revealControls();
      return;
    }

    if (now - lastTapRef.current.at < 320 && lastTapRef.current.side === side) {
      if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
      const nextAccum = lastTapRef.current.accum + playbackPrefs.seekStep;
      lastTapRef.current = { at: now, side, accum: nextAccum };
      if (side === "left") {
        if (!touchSeekCoalescerRef.current) {
          touchSeekCoalescerRef.current = createTouchSeekCoalescer({
            getCurrentTime: () => videoRef.current?.currentTime ?? clockStore.getCurrentTime(),
            getDuration: () => videoRef.current?.duration ?? Infinity,
            onCommitSeek: (targetSec) => {
              const video = videoRef.current;
              if (video) {
                video.currentTime = targetSec;
                clockStore.setCurrentTime(video.currentTime);
              }
            },
          });
        }
        const { targetTimeSec } = touchSeekCoalescerRef.current.tap(-playbackPrefs.seekStep, "left");
        clockStore.setCurrentTime(targetTimeSec);
        flashRipple("left", nextAccum);
      } else if (side === "right") {
        if (!touchSeekCoalescerRef.current) {
          touchSeekCoalescerRef.current = createTouchSeekCoalescer({
            getCurrentTime: () => videoRef.current?.currentTime ?? clockStore.getCurrentTime(),
            getDuration: () => videoRef.current?.duration ?? Infinity,
            onCommitSeek: (targetSec) => {
              const video = videoRef.current;
              if (video) {
                video.currentTime = targetSec;
                clockStore.setCurrentTime(video.currentTime);
              }
            },
          });
        }
        const { targetTimeSec } = touchSeekCoalescerRef.current.tap(playbackPrefs.seekStep, "right");
        clockStore.setCurrentTime(targetTimeSec);
        flashRipple("right", nextAccum);
      } else {
        lastTapRef.current = { at: 0, side: "center", accum: 0 };
        handleFullscreen();
      }
      return;
    }

    lastTapRef.current = { at: now, side, accum: 0 };

    if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
    tapTimerRef.current = window.setTimeout(() => {
      setControlsVisible((v) => {
        const next = !v;
        if (next) scheduleHide();
        return next;
      });
    }, 220);
  };

  const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    if (locked) return;
    event.preventDefault();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = Math.max(10, Math.min(Math.max(10, rect.width - 228), event.clientX - rect.left));
    const y = Math.max(10, Math.min(Math.max(10, rect.height - 265), event.clientY - rect.top));
    closeAllOverlays();
    setContextMenu({ x, y });
  };

  /* Stabilized callbacks for memoized PlayerMenus & leaf components */
  const handleCloseMenu = useCallback(() => setMenu(null), []);
  const handleTriggerLocalSub = useCallback(() => subInputRef.current?.click(), []);
  const handleJumpToChapter = useCallback(
    (sec: number) => {
      if (videoRef.current) {
        videoRef.current.currentTime = sec;
        clockStore.setCurrentTime(sec);
      }
    },
    [clockStore]
  );
  const handleToggleAmbientMenu = useCallback(() => {
    toggleAmbient();
    flashBadge(effectiveAmbient ? "Ambient mode off" : "Ambient mode on", "center");
  }, [toggleAmbient, effectiveAmbient, flashBadge]);
  const handleChangeFitMode = useCallback(
    (mode: VideoFitMode) => {
      setFitMode(mode);
      flashBadge(
        mode === "cover" ? "Zoom Fill" : mode === "fill" ? "Stretch" : "Fit Screen",
        "center"
      );
    },
    [flashBadge]
  );
  const handleChangeColorProfile = useCallback(
    (profile: CinemaColorProfile) => {
      setColorProfile(profile);
      flashBadge(
        profile === "standard"
          ? "Standard picture"
          : profile === "vivid"
            ? "Anime Vivid picture"
            : profile === "cinema"
              ? "Warm Cinema picture"
              : "Night Comfort picture",
        "center"
      );
    },
    [flashBadge]
  );
  const handleTogglePinControls = useCallback(() => {
    setPinControls((v) => {
      const next = !v;
      flashBadge(next ? "Controls pinned open" : "Controls auto-hide", "center");
      return next;
    });
  }, [flashBadge]);
  const handleToggleStats = useCallback(() => setShowStats((v) => !v), []);
  const handleCloseStats = useCallback(() => setShowStats(false), []);
  const handleShowShortcuts = useCallback(() => setShowShortcuts(true), []);
  const handleCloseShortcuts = useCallback(() => setShowShortcuts(false), []);
  const handleToggleChaptersMenu = useCallback(
    () => setMenu((m) => (m === "chapters" ? null : "chapters")),
    []
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const nextWidth = Math.round(el.getBoundingClientRect().width || el.clientWidth || 0);
      setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (observer) observer.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  const videoFilter = useMemo(
    () => buildVideoFilter(brightness, colorProfile, flashAttenuation),
    [brightness, colorProfile, flashAttenuation]
  );

  const effectiveVideoFilter =
    anime4kPreset !== "off" && anime4kStatus.cssFilter
      ? anime4kStatus.cssFilter
      : videoFilter;
  const hideVideoUnderGpu =
    anime4kPreset !== "off" &&
    !audioOnlyMode &&
    Boolean(anime4kStatus.gpuPresenting) &&
    !anime4kStatus.tainted &&
    !anime4kStatus.contextLost;

  useEffect(() => {
    deviceGovernorRef.current?.setGpuPresenting?.(hideVideoUnderGpu);
  }, [hideVideoUnderGpu]);

  const isLiteGlassActive =
    liteGlassPref ||
    (typeof document !== "undefined" && document.documentElement.dataset.liteGlass === "on");

  const hudShown = !isAndroidPip && controlsVisible && !locked;

  // Shared 1/8-res blurred video backdrop behind simultaneous player glass HUD pills
  const hudBackdropActive =
    !isAndroidPip &&
    !audioOnlyMode &&
    (hudShown || Boolean(menu) || Boolean(skipPrompt) || showStats || watchPartyOpen);

  useEffect(() => {
    const container = containerRef.current;
    const video = videoRef.current;
    const canvas = backdropCanvasRef.current;
    if (!container || !video || !canvas) return;
    const controller = createPlayerVideoBackdrop({ container, video, canvas });
    backdropControllerRef.current = controller;
    return () => {
      controller.dispose();
      backdropControllerRef.current = null;
    };
  }, [activeSlot]);

  useEffect(() => {
    backdropControllerRef.current?.setActive(hudBackdropActive);
  }, [hudBackdropActive]);

  // Sync LivingRoom Audio-Only HLS track selection + Android foreground service.
  useEffect(() => {
    const audioOnlyChanged = prevAudioOnlyModeRef.current !== audioOnlyMode;
    prevAudioOnlyModeRef.current = audioOnlyMode;
    if (audioOnlyMode) {
      void import("@/lib/livingRoomEngine")
        .then((mod) => {
          if (audioOnlyChanged) {
            mod.applyAudioOnlyTrackSelection(hlsRef.current, true);
          }
          mod.syncAndroidAudioForegroundService(playing, title);
        })
        .catch(() => undefined);
    } else if (audioOnlyChanged) {
      void import("@/lib/livingRoomEngine")
        .then((mod) => {
          const hlsInst = hlsRef.current;
          mod.applyAudioOnlyTrackSelection(hlsInst, false);
          if (hlsInst && selectedLevelRef.current >= 0) {
            hlsInst.autoLevelCapping = -1;
            hlsInst.currentLevel = selectedLevelRef.current;
          }
          mod.syncAndroidAudioForegroundService(false, title);
        })
        .catch(() => undefined);
    }
  }, [playing, audioOnlyMode, title]);

  // Phase 5: Frame-accurate rVFC A-B loop controller when both A and B points are active
  useEffect(() => {
    const video = videoRef.current;
    if (!video || abLoop.a === null || abLoop.b === null || abLoop.b <= abLoop.a) return;
    let stop: (() => void) | null = null;
    let alive = true;
    void import("@/lib/immersionStudio")
      .then((mod) => {
        if (!alive || !videoRef.current) return;
        const ctrl = mod.createRvfcAbLoopController(
          videoRef.current,
          () => abLoopRef.current,
          (targetSec) => clockStore.setCurrentTime(targetSec)
        );
        stop = () => ctrl.stop();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stop?.();
    };
  }, [abLoop.a, abLoop.b, clockStore, activeSlot]);

  // Phase 5: LivingRoom AirPlay MMS -> Native HLS Hot-Swap listener
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playlist) return;
    const onWirelessChange = () => {
      const target = video as HTMLVideoElement & { webkitCurrentPlaybackTargetIsWireless?: boolean };
      if (!target.webkitCurrentPlaybackTargetIsWireless) return;
      void import("@/lib/livingRoomEngine")
        .then((mod) => {
          const plan = mod.prepareAirPlayNativeHlsSwap({
            video,
            hls: hlsRef.current,
            nativeHlsUrl: playlist,
          });
          if (plan.swapped) {
            flashBadge("AirPlay: Native HLS active", "center");
          }
        })
        .catch(() => undefined);
    };
    video.addEventListener("webkitcurrentplaybacktargetiswirelesschanged", onWirelessChange);
    return () => {
      video.removeEventListener("webkitcurrentplaybacktargetiswirelesschanged", onWirelessChange);
    };
  }, [playlist, flashBadge, activeSlot]);

  useEffect(() => {
    onControlsVisibilityChange?.(hudShown);
  }, [hudShown, onControlsVisibilityChange]);

  useEffect(
    () => () => {
      onControlsVisibilityChange?.(false);
    },
    [onControlsVisibilityChange]
  );

  const fitClass =
    fitMode === "cover" ? "object-cover" : fitMode === "fill" ? "object-fill" : "object-contain";

  const activeVideoElement = activeSlot === "A" ? slotAVideoRef.current : slotBVideoRef.current;

  const handleActiveVideoEnded = (slot: import("@/lib/gaplessBinge").GaplessSlotId) => {
    if (activeSlotRef.current !== slot) return;
    if (loopVideo && videoRef.current) {
      videoRef.current.currentTime = 0;
      void videoRef.current.play().catch(() => undefined);
      return;
    }
    if (sleepTimer === "ep") {
      setSleepTimer("off");
      flashBadge("Sleep timer stopped playback", "center");
      return;
    }
    // Wave C: Anime Club Mode shared Up-Next Queue auto-advance
    if (
      watchPartySessionRef.current &&
      partyQueueRef.current.length > 0 &&
      canPartyControlPlayback(partyRoleRef.current, partyControlModeRef.current)
    ) {
      const popped = popNextPartyQueue(partyQueueRef.current);
      if (popped.next) {
        setPartyQueue(popped.rest);
        watchPartySessionRef.current.broadcastQueue(popped.rest);
        watchPartySessionRef.current.broadcastAdvanceEpisode(popped.next);
        flashBadge(`Party Up-Next: Ep ${popped.next.episodeNumber}`, "center");
        onNavigatePartyEpisode?.(popped.next.animeId, popped.next.episodeNumber);
        return;
      }
    }
    if (
      autoNext &&
      nextEpisodeSpec &&
      onGaplessSwap &&
      gaplessControllerRef.current &&
      gaplessControllerRef.current.getState() === "ready" &&
      gaplessControllerRef.current.getPrewarmedSource()?.episodeKey === nextEpisodeSpec.episodeKey
    ) {
      const controller = gaplessControllerRef.current;
      const targetSpec = nextEpisodeSpec;
      const previousUrl = playlist;
      void controller
        .swap({ crossfadeMs: 25, audioCrossfadeMs: 25 })
        .then((res) => {
          if (res.swapped) {
            const incomingVideo =
              res.activeSlot === "A" ? slotAVideoRef.current : slotBVideoRef.current;
            const promotedStandby = incomingVideo
              ? standbyHlsMapRef.current.get(incomingVideo) ?? null
              : null;
            if (incomingVideo && promotedStandby) {
              standbyHlsMapRef.current.delete(incomingVideo);
              hlsRef.current = promotedStandby.hls;
            }
            activeSlotRef.current = res.activeSlot;
            videoRef.current = incomingVideo;
            gaplessPromotedRef.current = {
              specEpisodeKey: targetSpec.episodeKey,
              url: targetSpec.url,
              previousUrl,
              slot: res.activeSlot,
              hls: promotedStandby?.hls ?? null,
              throughRelay: promotedStandby?.throughRelay ?? false,
              cleanupPrewarmListeners: promotedStandby?.cleanupPrewarmListeners,
            };
            setActiveSlot(res.activeSlot);
            if (incomingVideo) {
              hasPlayedFrameRef.current = true;
              setHasFirstFrame(true);
              setBuffering(false);
              setPlaying(!incomingVideo.paused);
              clockStore.setCurrentTime(incomingVideo.currentTime || 0);
              if (Number.isFinite(incomingVideo.duration) && incomingVideo.duration > 0) {
                setDuration(incomingVideo.duration);
              }
            }
            onGaplessSwap(targetSpec.episodeKey);
          } else {
            onEnded();
          }
        })
        .catch(() => onEnded());
      return;
    }
    onEnded();
  };

  const slotAIsActive = activeSlot === "A";
  const slotBIsActive = activeSlot === "B";
  const mountStandbySlotB = allowStandbyDecoder && (Boolean(nextEpisodeSpec) || slotBIsActive);

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      style={{ containerType: "inline-size" }}
      data-testid="zenkai-native-player"
      data-active-slot={activeSlot}
      data-fullscreen={isFullscreen ? "true" : undefined}
      data-android-pip={isAndroidPip ? "true" : undefined}
      data-web-pip={isPip ? "true" : undefined}
      onContextMenu={handleContextMenu}
      className={`native-player group/player relative h-full w-full select-none overflow-hidden bg-black ${
        !hudShown && playing ? "cursor-none" : ""
      }`}
      onMouseMove={(e) => {
        if (isCoarsePointer()) return;
        void e;
        revealControls();
      }}
      onMouseLeave={() => {
        // NEVER hide on synthetic touch mouseleave — only desktop mouse leave triggers idle fade!
        if (isCoarsePointer()) return;
        if (playing && !pinControls && !hasBlockingOverlay && !dragging && !volumeDragActiveRef.current && !focusedControlsRef.current) {
          hoveringControlsRef.current = false;
          if (leaveTimerRef.current) window.clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = window.setTimeout(() => {
            if (!pinControls && !hoveringControlsRef.current && !focusedControlsRef.current) {
              setControlsVisible(false);
            }
          }, LEAVE_HIDE_MS);
        }
      }}
    >
      <video
        ref={setSlotARef}
        data-slot="A"
        crossOrigin="anonymous"
        loop={slotAIsActive ? loopVideo : false}
        style={{
          opacity: slotAIsActive && !audioOnlyMode ? (hideVideoUnderGpu ? 0.0001 : 1) : 0,
          zIndex: slotAIsActive ? 2 : 1,
          pointerEvents: slotAIsActive && !audioOnlyMode ? "auto" : "none",
          ...(slotAIsActive && effectiveVideoFilter ? { filter: effectiveVideoFilter } : {}),
        }}
        className={`absolute inset-0 h-full w-full bg-transparent transition-[filter,opacity] duration-150 ${fitClass}`}
        playsInline
        preload={slotAIsActive ? "auto" : "none"}
        aria-label={slotAIsActive ? title : undefined}
        aria-hidden={slotAIsActive ? undefined : true}
        tabIndex={slotAIsActive ? undefined : -1}
        onPlaying={slotAIsActive ? onPlayback : undefined}
        onEnded={() => handleActiveVideoEnded("A")}
      />

      {/* Wave C: Background Audio-Only Mode dim stage (saves GPU/battery while keeping MediaSession active) */}
      {audioOnlyMode && (
        <div
          data-testid="audio-only-stage"
          className="wave-c-audio-only-stage"
          onClick={(e) => {
            e.stopPropagation();
            revealControls();
          }}
        >
          {poster && (
            <img
              src={poster}
              alt=""
              aria-hidden="true"
              className="h-24 w-24 rounded-2xl object-cover shadow-2xl ring-1 ring-white/20 sm:h-28 sm:w-28"
            />
          )}
          <div className="wave-c-eq-bars" aria-hidden="true">
            <span className="wave-c-eq-bar" />
            <span className="wave-c-eq-bar" />
            <span className="wave-c-eq-bar" />
            <span className="wave-c-eq-bar" />
          </div>
          <p className="max-w-md truncate text-[14px] font-bold text-white">{title}</p>
          <p className="text-[11.5px] text-white/60">
            Audio-Only Mode · Video rendering paused to save battery
          </p>
          <button
            type="button"
            onClick={() => {
              setAudioOnlyMode(false);
              flashBadge("Video restored", "center");
            }}
            className="press rounded-full bg-white/14 px-4 py-1.5 text-[12px] font-semibold text-white ring-1 ring-white/20 hover:bg-white/22"
          >
            Return to Video
          </button>
        </div>
      )}

      {/* Shared 1/8-Res Video Backdrop Canvas for Player HUD (idle: display: none) */}
      <canvas
        ref={backdropCanvasRef}
        aria-hidden="true"
        data-testid="player-video-backdrop"
        className="player-video-backdrop"
      />

      {/* Dual-<video> slot B for Wave 2B Gapless Binge 0ms crossfade/swap (mounts on demand when nextEpisodeSpec is ready and stays mounted while slot B is active so finales never unmount active slot B) */}
      {mountStandbySlotB && (
        <video
          ref={setSlotBRef}
          data-slot="B"
          crossOrigin="anonymous"
          loop={slotBIsActive ? loopVideo : false}
          style={{
            opacity: slotBIsActive && !audioOnlyMode ? (hideVideoUnderGpu ? 0.0001 : 1) : 0,
            zIndex: slotBIsActive ? 2 : 1,
            pointerEvents: slotBIsActive && !audioOnlyMode ? "auto" : "none",
            ...(slotBIsActive && effectiveVideoFilter ? { filter: effectiveVideoFilter } : {}),
          }}
          className={`absolute inset-0 h-full w-full bg-transparent transition-[filter,opacity] duration-150 ${fitClass}`}
          playsInline
          preload={slotBIsActive ? "auto" : "none"}
          aria-label={slotBIsActive ? title : undefined}
          aria-hidden={slotBIsActive ? undefined : true}
          tabIndex={slotBIsActive ? undefined : -1}
          onPlaying={slotBIsActive ? onPlayback : undefined}
          onEnded={() => handleActiveVideoEnded("B")}
        />
      )}

      {/* Lazy-Loaded Zankai HyperRes-2× 4-Tier GPU Canvas Bridge */}
      {anime4kPreset !== "off" && !audioOnlyMode && (
        <Suspense fallback={null}>
          <Anime4KCanvasBridge
            video={activeVideoElement}
            preset={anime4kPreset}
            splitPosition={anime4kSplit}
            fitMode={fitMode}
            playing={playing}
            videoFilter={videoFilter}
            loupe={anime4kLoupe}
            onStatusChange={setAnime4kStatus}
            onCaptureFrameReady={handleCaptureFrameReady}
          />
        </Suspense>
      )}

      {/* Phase 4: On-Stage Draggable Split-Comparison Handle (z-[16]) */}
      {!isAndroidPip && anime4kPreset !== "off" && !audioOnlyMode && anime4kSplit > 0 && anime4kSplit < 1 && (
        <div
          data-testid="hyperres-split-overlay"
          className="pointer-events-none absolute inset-0 z-[16] select-none"
        >
          <div
            style={{ left: `${anime4kSplit * 100}%`, marginLeft: -12, cursor: "ew-resize" }}
            className="pointer-events-auto absolute inset-y-0 flex w-6 items-center justify-center touch-none"
            role="slider"
            tabIndex={0}
            data-testid="hyperres-split-handle"
            aria-label="Drag to compare Original and HyperRes-2x"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(anime4kSplit * 100)}
            onPointerDown={(e) => {
              e.stopPropagation();
              safeSetPointerCapture(e.currentTarget, e.pointerId);
              const rect = containerRef.current?.getBoundingClientRect();
              if (rect && rect.width > 0) {
                const ratio = (e.clientX - rect.left) / rect.width;
                setAnime4kSplit(clampSplitPosition(Math.min(0.98, Math.max(0.02, ratio))));
              }
            }}
            onPointerMove={(e) => {
              if ((e.buttons & 1) === 0 && e.pointerType === "mouse") return;
              const rect = containerRef.current?.getBoundingClientRect();
              if (rect && rect.width > 0) {
                const ratio = (e.clientX - rect.left) / rect.width;
                setAnime4kSplit(clampSplitPosition(Math.min(0.98, Math.max(0.02, ratio))));
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                e.stopPropagation();
                setAnime4kSplit((p) => clampSplitPosition(Math.max(0.02, p - 0.05)));
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                e.stopPropagation();
                setAnime4kSplit((p) => clampSplitPosition(Math.min(0.98, p + 0.05)));
              }
            }}
          >
            <div style={{ width: 1 }} className="h-full bg-white shadow-lg" />
            <div className="glass-strong absolute flex h-9 w-9 items-center justify-center rounded-full border border-white/40 text-[11px] font-bold text-white shadow-xl">
              ⇄
            </div>
          </div>
          <span
            data-testid="hyperres-split-label-original"
            style={{
              top: hudShown
                ? isMiniplayer
                  ? "3.25rem"
                  : "calc(clamp(3.75rem, 11vw, 5.25rem) + var(--player-safe-top, 0px))"
                : "calc(0.75rem + var(--player-safe-top, 0px))",
            }}
            className="glass liquid-player-pill absolute left-3 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white/90 transition-[top] duration-200"
          >
            Original
          </span>
          <span
            data-testid="hyperres-split-label-enhanced"
            style={{
              top: hudShown
                ? isMiniplayer
                  ? "3.25rem"
                  : "calc(clamp(3.75rem, 11vw, 5.25rem) + var(--player-safe-top, 0px))"
                : "calc(0.75rem + var(--player-safe-top, 0px))",
            }}
            className="glass liquid-player-pill absolute right-3 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-200 transition-[top] duration-200"
          >
            HyperRes-2×
          </span>
        </div>
      )}

      {/* Phase 4: Draggable 4× In-Shader Magnifier Loupe Handle (z-[16]) */}
      {!isAndroidPip && anime4kPreset !== "off" && !audioOnlyMode && anime4kLoupe.enabled && (
        <div
          data-testid="hyperres-loupe-handle"
          role="button"
          tabIndex={0}
          aria-label="Drag 4x magnifier loupe"
          style={{
            left: `${anime4kLoupe.x * 100}%`,
            top: `${anime4kLoupe.y * 100}%`,
            width: 80,
            height: 80,
            marginLeft: -40,
            marginTop: -40,
            cursor: "move",
          }}
          onPointerDown={(e) => {
            e.stopPropagation();
            safeSetPointerCapture(e.currentTarget, e.pointerId);
          }}
          onPointerMove={(e) => {
            if ((e.buttons & 1) === 0 && e.pointerType === "mouse") return;
            const rect = containerRef.current?.getBoundingClientRect();
            if (rect && rect.width > 0 && rect.height > 0) {
              const nx = (e.clientX - rect.left) / rect.width;
              const ny = (e.clientY - rect.top) / rect.height;
              setAnime4kLoupe((prev) => clampLoupeConfig({ ...prev, x: nx, y: ny }));
            }
          }}
          className="absolute z-[16] flex items-end justify-center rounded-full border-2 border-white/40 bg-transparent p-1 text-[10px] font-semibold text-white shadow-xl touch-none"
        >
          <span className="rounded-full bg-black/70 px-1.5 py-0.5">4× Loupe</span>
        </div>
      )}

      {/* ITU-R BT.1702 Photosensitive Flash Guard subtle active indicator */}
      {!isAndroidPip && flashAttenuation > 0.05 && (
        <div
          data-testid="flash-guard-indicator"
          aria-live="polite"
          className="glass-strong liquid-player-pill pointer-events-none absolute left-3 top-3 z-[25] flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold text-amber-200 shadow-lg"
        >
          <span>Flash Guard Active</span>
        </div>
      )}

      {/* Ephemeral Liquid Glass Watch Party Emoji Reactions */}
      {!isAndroidPip && floatingReactions.length > 0 && (
        <div
          data-testid="watch-party-reactions-layer"
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[24] overflow-hidden"
        >
          {floatingReactions.map((r) => (
            <span
              key={r.id}
              style={{ left: `${r.leftPct}%`, bottom: "16%" }}
              className={`glass liquid-player-pill absolute rounded-full px-2.5 py-1 text-[18px] shadow-lg ${
                isLiteGlassActive ? "" : "motion-safe:animate-bounce"
              }`}
            >
              {r.emoji}
            </span>
          ))}
        </div>
      )}

      {/* Full-bleed cinema startup backdrop (replaces narrow portrait <video poster> black bars) */}
      {backdropMounted && (
        <div
          aria-hidden="true"
          data-testid="player-cinema-backdrop"
          onTransitionEnd={(e) => {
            if (hasFirstFrame && e.propertyName === "opacity") {
              setBackdropMounted(false);
            }
          }}
          className={`pointer-events-none absolute inset-0 z-[10] overflow-hidden bg-[#060b16] transition-opacity duration-500 ${
            hasFirstFrame ? "opacity-0" : "opacity-100"
          }`}
        >
          {banner ? (
            <img
              src={banner}
              alt=""
              className="h-full w-full scale-[1.03] object-cover brightness-[0.72] saturate-110"
              decoding="async" />
          ) : poster ? (
            <img
              src={poster}
              alt=""
              className={resolveBackdropPosterClass(isLiteGlassActive)}
              decoding="async" />
          ) : null}
          <div className="absolute inset-0 bg-gradient-to-t from-[#060b16]/90 via-[#060b16]/25 to-[#060b16]/60" />
        </div>
      )}

      {/* Subtle full-frame cinema scrim while controls are visible for crisp contrast over bright frames */}
      {!isAndroidPip && (
        <div
          aria-hidden="true"
          data-testid="player-cinema-scrim"
          className={`pointer-events-none absolute inset-0 z-[12] bg-black/28 transition-opacity duration-200 ${
            hudShown ? "opacity-100" : "opacity-0"
          }`}
        />
      )}

      {/* Interactive click / double-tap / hold-to-2x / vertical-swipe stage layer */}
      <div
        className="absolute inset-0 z-[15] touch-pan-x"
        onClick={handleStageClick}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={endHoldBoost}
        onPointerCancel={endHoldBoost}
        onPointerLeave={handleStagePointerLeave}
        aria-hidden="true"
      />

      {/* Hidden local subtitle file input (.vtt / .srt / .ass / .ssa) */}
      <input
        ref={subInputRef}
        type="file"
        accept=".vtt,.srt,.ass,.ssa,text/vtt"
        className="sr-only"
        aria-label="Upload local subtitle file"
        onChange={handleLocalSubtitleFile}
      />

      {/* Broadcast-Grade Safe-Text WebVTT Subtitle Overlay (isolated clock subscriber) */}
      <PlayerSubtitleOverlay
        clockStore={clockStore}
        activeTrackUrl={activeTrackUrl}
        cues={cues}
        subtitlesPrefs={subtitlesPrefs}
        timingOffset={sessionSubOffset}
        subtitleVisionStore={subtitleVisionStore}
        controlsVisible={hudShown}
        locked={locked}
        isPip={isPip}
        isAndroidPip={isAndroidPip}
        containerWidth={containerWidth}
        immersionMode={immersionOpen}
        tokenizeLine={immersionOpen ? immersionTokenizer : undefined}
        onSelectImmersionToken={(token, cueText) => {
          setStageImmersionToken({
            surface: token.surface,
            reading: token.reading,
            cueText,
            requestId: Date.now(),
          });
          if (!immersionOpen) setImmersionOpen(true);
        }}
      />

      {/* In-stage Picture-in-Picture status indicator (web PiP only; never shown inside Android PiP window) */}
      {isPip && !isAndroidPip && (
        <div
          data-testid="player-pip-notice"
          className="liquid-dialog-backdrop pointer-events-none absolute inset-0 z-[22] flex items-center justify-center px-4"
        >
          <div className="glass-strong liquid-player-menu pointer-events-auto flex flex-col items-center gap-2.5 rounded-2xl px-5 py-4 text-center text-[var(--ink)] shadow-2xl">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--accent)]/20 text-[var(--accent)] ring-1 ring-[var(--accent)]/35">
              <BsPip size={18} />
            </span>
            <p className="text-[13px] font-semibold tracking-tight text-white">
              Playing in Picture-in-Picture
            </p>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                togglePip();
              }}
              className="press rounded-full bg-white/14 px-3.5 py-1.5 text-[11.5px] font-semibold text-white transition hover:bg-white/22"
            >
              Return to player
            </button>
          </div>
        </div>
      )}

      {/* YouTube Signature Double-Tap Semicircle Ripple Overlay (translucent gradient, no full-frame blur readback) */}
      {!isAndroidPip && rippleSeek && (
        <div
          key={rippleSeek.key}
          aria-hidden="true"
          data-testid="player-seek-ripple"
          className={`pointer-events-none absolute inset-y-0 z-30 flex w-[42%] flex-col items-center justify-center animate-pulse ${
            rippleSeek.side === "left"
              ? "left-0 rounded-r-[999px] bg-gradient-to-r from-white/18 via-white/10 to-white/[0.03]"
              : "right-0 rounded-l-[999px] bg-gradient-to-l from-white/18 via-white/10 to-white/[0.03]"
          }`}
        >
          <span className="text-[18px] font-bold tracking-[0.18em] text-white drop-shadow">
            {rippleSeek.side === "left" ? "«««" : "»»»"}
          </span>
          <span className="mt-1 text-[13px] font-bold text-white drop-shadow tnum">
            {rippleSeek.accum} seconds
          </span>
        </div>
      )}

      {/* YouTube Center Play / Pause / Mute Bezel Micro-Animation */}
      {!isAndroidPip && bezelFlash && (
        <div
          key={bezelFlash.key}
          data-testid="player-bezel-flash"
          data-bezel-kind={bezelFlash.kind}
          aria-hidden="true"
          className="player-bezel-pop glass liquid-player-pill liquid-player-pill--soft pointer-events-none absolute left-1/2 top-1/2 z-[25] flex h-16 w-16 items-center justify-center rounded-full text-[var(--ink)]"
        >
          {bezelFlash.kind === "play" ? (
            <BsPlayFill size={30} className="ml-0.5" />
          ) : bezelFlash.kind === "pause" ? (
            <BsPauseFill size={30} />
          ) : bezelFlash.kind === "mute" ? (
            <BsVolumeMuteFill size={26} />
          ) : (
            <BsVolumeUpFill size={26} />
          )}
        </div>
      )}

      {/* Vertical Touch Swipe Brightness / Volume Glass Indicator (isolated leaf subscriber) */}
      {!isAndroidPip && <PlayerSwipeHud store={swipeHudStore} />}

      {/* YouTube Stats for Nerds Interactive Panel (lazy-loaded isolated clock subscriber) */}
      {!isAndroidPip && showStats && !locked && (
        <Suspense fallback={null}>
          <PlayerStatsOverlay
            clockStore={clockStore}
            videoRef={videoRef}
            containerRef={containerRef}
            hlsRef={hlsRef}
            hlsTelemetryRef={hlsTelemetryRef}
            sourceLabel={sourceLabel}
            backupCount={backupCount}
            selectedLevel={selectedLevel}
            levels={levels}
            activeHeight={activeHeight}
            muted={muted}
            volume={volume}
            audioBoost={audioBoost}
            stableVolume={stableVolume}
            speed={speed}
            fitMode={fitMode}
            loopVideo={loopVideo}
            onClose={handleCloseStats}
            onFlashBadge={flashBadge}
          />
        </Suspense>
      )}

      {/* YouTube Right-Click Context Menu (lazy-loaded on right-click) */}
      {!isAndroidPip && contextMenu && (
        <Suspense fallback={null}>
          <PlayerContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            clockStore={clockStore}
            loopVideo={loopVideo}
            effectiveAmbient={effectiveAmbient}
            pipSupported={pipSupported}
            showStats={showStats}
            fallbackFocusRef={containerRef}
            onToggleLoopVideo={toggleLoopVideo}
            onCopyShareUrl={(withTime) => void copyShareUrl(withTime)}
            onToggleAmbient={toggleAmbient}
            onTogglePip={() => void togglePip()}
            onToggleStats={handleToggleStats}
            onShowShortcuts={handleShowShortcuts}
            onClose={() => setContextMenu(null)}
          />
        </Suspense>
      )}

      {/* Inline Sub/Dub hot-swap indicator */}
      {!isAndroidPip && switchingLang && (
        <div
          role="status"
          aria-live="polite"
          className="glass-strong liquid-player-pill pointer-events-none absolute left-1/2 top-4 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)] shadow-xl"
        >
          <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/25 border-t-[var(--accent)]" />
          Switching to {switchingLang === "dub" ? "Dub" : "Sub"}…
        </div>
      )}

      {/* Hold-to-2× speed floating indicator */}
      {!isAndroidPip && holdBoost && (
        <div className="glass-strong liquid-player-pill pointer-events-none absolute left-1/2 top-4 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)]">
          <BsFastForwardFill size={12} className="text-[var(--accent)]" />
          2× Speed
        </div>
      )}

      {/* Fine scrubbing slide-up indicator */}
      {!isAndroidPip && fineScrubbing && (
        <div className="glass-strong liquid-player-pill pointer-events-none absolute left-1/2 top-4 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-semibold text-[var(--ink)]">
          Fine scrubbing (0.25×) · Slide down for normal
        </div>
      )}

      {/* One-tap unmute pill if browser autoplay policy forced muted start */}
      {!isAndroidPip && mutedByPolicy && playing && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            toggleMute();
          }}
          className="press glass-strong liquid-player-pill absolute left-1/2 top-12 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full px-4 py-2 text-[12.5px] font-semibold text-[var(--ink)] shadow-xl transition sm:top-4"
        >
          <BsVolumeMuteFill size={15} className="text-[var(--accent)]" />
          Tap for sound
        </button>
      )}

      {/* Screen Locked unlock pill */}
      {!isAndroidPip && locked && (lockHint || !playing) && (
        <button
          type="button"
          data-testid="player-unlock-pill"
          onClick={(e) => {
            e.stopPropagation();
            setLocked(false);
            revealControls();
          }}
          aria-label="Unlock player controls"
          className="player-unlock-pill press glass-strong liquid-player-pill absolute z-40 inline-flex items-center whitespace-nowrap rounded-full font-medium text-[var(--ink)] shadow-xl"
        >
          <BsLockFill size={11} className="shrink-0 text-[var(--accent)]" />
          <span className="hidden sm:inline">Screen locked</span>
          <span className="sm:hidden">Locked</span>
          <span className="player-unlock-pill__action rounded-full bg-white/16 font-semibold text-white">
            Unlock
          </span>
        </button>
      )}

      {/* Seek / Resume / Auto-Skip / Volume visual feedback */}
      {!isAndroidPip && seekBadge && (
        <div
          className={`glass-strong liquid-player-pill pointer-events-none absolute top-1/2 z-30 flex -translate-y-1/2 items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-semibold text-[var(--ink)] shadow-xl ${
            seekBadge.side === "left"
              ? "left-6"
              : seekBadge.side === "right"
                ? "right-6"
                : "left-1/2 -translate-x-1/2"
          }`}
        >
          {seekBadge.text}
        </div>
      )}

      {/* Center buffering spinner or refined Cinema Transport Medallion (positioned cleanly ABOVE subtitles!) */}
      {isAndroidPip ? null : buffering ? (
        <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2">
          <span className="h-10 w-10 animate-spin rounded-full border-[2.5px] border-white/15 border-t-[var(--accent)] sm:h-11 sm:w-11" />
          {longBuffering && (
            <span className="glass liquid-player-pill rounded-full px-3 py-1 text-[11.5px] font-medium text-[var(--ink)]">
              Buffering…
            </span>
          )}
        </div>
      ) : !playing && !dragging && !locked && !bezelFlash ? (
        <div
          data-testid="player-center-play-overlay"
          className="pointer-events-none absolute inset-0 z-20 flex -translate-y-4 flex-col items-center justify-center gap-3.5 sm:-translate-y-2"
        >
          <div className="flex items-center justify-center gap-6 sm:gap-10">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                seekBy(-playbackPrefs.seekStep);
              }}
              aria-label={`Rewind ${playbackPrefs.seekStep} seconds`}
              className="pointer-events-auto press glass liquid-player-pill flex h-11 w-11 items-center justify-center rounded-full text-[var(--ink)] transition sm:hidden"
            >
              <BsArrowCounterclockwise size={18} />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                togglePlay(false);
              }}
              aria-label="Play episode"
              className="pointer-events-auto press flex h-13 w-13 items-center justify-center rounded-full bg-white/95 text-[#0e1424] shadow-[0_14px_38px_rgba(0,0,0,0.65)] transition hover:scale-105 sm:h-[68px] sm:w-[68px]"
            >
              <BsPlayFill size={28} className="ml-0.5 sm:hidden" />
              <BsPlayFill size={34} className="ml-1 hidden sm:block" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                seekBy(playbackPrefs.seekStep);
              }}
              aria-label={`Forward ${playbackPrefs.seekStep} seconds`}
              className="pointer-events-auto press glass liquid-player-pill flex h-11 w-11 items-center justify-center rounded-full text-[var(--ink)] transition sm:hidden"
            >
              <BsArrowClockwise size={18} />
            </button>
          </div>
          {hasFirstFrame && (
            <div className="pointer-events-auto hidden items-center gap-2 sm:flex">
              <button
                type="button"
                data-testid="pause-recap-pill"
                onClick={(e) => {
                  e.stopPropagation();
                  closeAllOverlays();
                  setRecapOpen(true);
                }}
                className="press glass liquid-player-pill rounded-full px-3 py-1.5 text-[11px] font-semibold text-white/90 hover:bg-white/20"
              >
                Recap &amp; Cast
              </button>
              <button
                type="button"
                data-testid="pause-sign-lens-pill"
                onClick={(e) => {
                  e.stopPropagation();
                  closeAllOverlays();
                  setSignLensOpen(true);
                }}
                className="press glass liquid-player-pill rounded-full px-3 py-1.5 text-[11px] font-semibold text-sky-200 hover:bg-white/20"
              >
                Sign Lens
              </button>
            </div>
          )}
        </div>
      ) : null}

      {/* Floating Chapter Skip Intro / Outro button (stacked above bottom dock at z-[35]) */}
      {!isAndroidPip && skipPrompt && !locked && (
        <button
          type="button"
          data-testid="player-skip-pill"
          onPointerEnter={onControlsPointerEnter}
          onPointerLeave={onControlsPointerLeave}
          onClick={(e) => {
            e.stopPropagation();
            autoSkippedRef.current.add(skipPrompt.id);
            persistConfirmedSkipReference({
              type: skipPrompt.type,
              start: skipPrompt.from,
              end: skipPrompt.to,
            });
            const video = videoRef.current;
            const target =
              video && Number.isFinite(video.duration) && video.duration > 0
                ? Math.min(video.duration, skipPrompt.to)
                : skipPrompt.to;
            if (video) {
              video.currentTime = target;
              clockStore.setCurrentTime(target);
            }
            broadcastPartyEvent("skip", target, undefined, skipPrompt.badgeText);
            setSkipPrompt(null);
            flashBadge(skipPrompt.badgeText, "center");
          }}
          className={`player-skip-pill press glass-strong liquid-player-pill absolute z-[35] inline-flex min-h-11 min-w-11 items-center gap-2 rounded-full px-4 py-2 text-[12.5px] font-semibold text-[var(--ink)] shadow-2xl transition ${
            hudShown ? "player-skip-pill--hud" : ""
          }`}
        >
          <BsSkipForwardFill size={13} className="text-[var(--accent)]" />
          {skipPrompt.label}
        </button>
      )}

      {/* 5-Second Auto-Skip Undo Toast */}
      {!isAndroidPip && autoSkipUndo && !locked && (
        <div
          data-testid="auto-skip-undo-toast"
          className={`player-skip-pill glass-strong liquid-player-pill absolute z-[36] inline-flex min-h-11 items-center gap-2.5 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)] shadow-2xl ${
            hudShown ? "player-skip-pill--hud" : ""
          }`}
        >
          <span>Skipped {autoSkipUndo.label.replace(/^Skip\s+/i, "")}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const video = videoRef.current;
              if (video) {
                video.currentTime = autoSkipUndo.previousTime;
                clockStore.setCurrentTime(autoSkipUndo.previousTime);
              }
              if (autoSkipUndoTimerRef.current !== null) {
                window.clearTimeout(autoSkipUndoTimerRef.current);
                autoSkipUndoTimerRef.current = null;
              }
              setAutoSkipUndo(null);
              flashBadge("Auto-skip undone", "center");
            }}
            className="press rounded-full bg-[var(--accent)] px-2.5 py-1 text-[11px] font-bold text-black"
          >
            Undo
          </button>
        </div>
      )}

      {/* ── Top Cinema Scrim & Header Bar ── */}
      {!isAndroidPip && (
      <div
        data-testid="player-top-bar"
        className={`pointer-events-none absolute inset-x-0 top-0 z-30 bg-gradient-to-b from-black/84 via-black/42 to-transparent transition-[opacity,visibility] duration-200 ${
          isMiniplayer ? "player-top-bar--mini" : "player-top-bar"
        } ${
          hudShown ? "visible opacity-100" : "invisible opacity-0"
        }`}
      >
        <div className="flex items-center justify-between gap-2.5">
          <div className={`min-w-0 ${isMiniplayer ? "pr-36" : ""}`}>
            <p className={`truncate font-bold tracking-[-0.015em] text-white drop-shadow-[0_1px_6px_rgba(0,0,0,0.8)] ${
              isMiniplayer ? "text-[12px]" : "text-[13.5px] sm:text-[15.5px]"
            }`}>
              {title}
            </p>
            {!isMiniplayer && (
              <p className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] font-medium text-white/75 sm:text-[11.5px]">
                <span className="truncate">
                  {[subtitleMeta, lang.toUpperCase(), sourceLabel, activeHeight ? `${activeHeight}p` : null]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {sourceQuality.shortLabel && (
                  <span
                    data-testid="player-quality-badge"
                    className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9.5px] font-bold tracking-wide uppercase ${qualityBadgeClasses(sourceQuality.badgeTone)}`}
                  >
                    {sourceQuality.shortLabel}
                  </span>
                )}
                {sourceQuality.recommendCamAudioDsp && !camDspDismissed && (
                  <button
                    type="button"
                    data-testid="cam-dsp-suggest-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = { ...audioPrefs, camCleanup: true } as AudioMasteringPrefs;
                      void applyMasteringSettings(next, true);
                      setCamDspDismissed(true);
                      flashBadge("CAM Audio DSP enabled", "center");
                    }}
                    className="pointer-events-auto shrink-0 rounded-full border border-amber-300/45 bg-amber-400/20 px-2 py-0.5 text-[10px] font-bold text-amber-100 hover:bg-amber-400/30"
                  >
                    Clean CAM Audio
                  </button>
                )}
                <PlayerSleepBadge
                  sleepTimer={sleepTimer}
                  sleepEndsAt={sleepEndsAt}
                  variant="header"
                />
              </p>
            )}
          </div>

          {!isMiniplayer && (
            <div
              onClick={(e) => e.stopPropagation()}
              onPointerDownCapture={revealControls}
              onPointerEnter={onControlsPointerEnter}
              onPointerLeave={onControlsPointerLeave}
              onFocusCapture={onControlsFocusCapture}
              onBlurCapture={onControlsBlurCapture}
              className={`flex shrink-0 items-center gap-1.5 ${
                hudShown ? "pointer-events-auto" : "pointer-events-none"
              }`}
            >
              {/* +85s Anime OP Skip on Desktop (inside Tools sheet on compact phones to keep header clean!) */}
              {!skipPrompt && duration > 120 && (
                <button
                  type="button"
                  onClick={skipOpening}
                  title="Skip anime opening (+85s · shortcut S)"
                  aria-label="Skip opening 85 seconds"
                  className="press glass liquid-player-pill hidden h-11 min-w-11 items-center gap-1.5 rounded-full px-3.5 text-[11.5px] font-semibold text-[var(--ink)] transition whitespace-nowrap sm:inline-flex"
                >
                  <BsSkipForwardFill size={11} className="text-[var(--accent)]" />
                  <span>+85s OP</span>
                </button>
              )}

              {/* Screen Lock toggle */}
              <button
                type="button"
                onClick={() => {
                  setMenu(null);
                  setLocked(true);
                  showLockHint(1500);
                }}
                aria-label="Lock player controls"
                title="Lock controls"
                className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white active:bg-white/20"
              >
                <BsUnlockFill size={16} className="drop-shadow-[0_1px_4px_rgba(0,0,0,0.65)]" />
              </button>
            </div>
          )}
        </div>
      </div>
      )}

      {/* ── Bottom Cinema Scrim & Precision Control Bar ── */}
      {!isAndroidPip && (
      <div
        data-testid="player-controls-dock"
        className={`pointer-events-none absolute inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/94 via-black/62 to-transparent transition-[opacity,transform,visibility] duration-200 ${
          isMiniplayer ? "player-bottom-dock--mini" : "player-bottom-dock"
        } ${
          hudShown
            ? "visible translate-y-0 opacity-100"
            : "invisible translate-y-1.5 opacity-0"
        }`}
      >
        <div className="relative">
          {/* Interactive Cinema Timeline Scrub Bar (isolated clock subscriber) */}
          <div
            onClick={(e) => e.stopPropagation()}
            onPointerDownCapture={revealControls}
            onPointerEnter={onControlsPointerEnter}
            onPointerLeave={onControlsPointerLeave}
            onFocusCapture={onControlsFocusCapture}
            onBlurCapture={onControlsBlurCapture}
            className={hudShown ? "pointer-events-auto" : "pointer-events-none"}
          >
            <PlayerTimeline
              clockStore={clockStore}
              duration={duration}
              intro={intro}
              outro={outro}
              skipMarkers={mergedSkipMarkers}
              abLoop={abLoop}
              chapters={chapters}
              dragging={dragging}
              onDraggingChange={setDragging}
              onFineScrubbingChange={setFineScrubbing}
              onSeekToRatio={seekToRatio}
              lookupThumbnail={storyboardLookup}
              preferRelay={preferRelay}
              relayAssetUrl={relayedAsset}
              onTimelineInteract={handleTimelineInteract}
              hypeHeatmapPath={performancePrefs.hypeHeatmap ? hypeHeatmapPath : null}
            />
          </div>

          {/* Container-Driven Balanced Control Row (empty middle space passes clicks to video stage) */}
          <div
            data-testid="player-control-row"
            className="mt-0 flex items-center justify-between gap-0 @[520px]:gap-2"
          >
            {/* Left cluster: Play, Prev/Next, Seek, Volume, Timecode, Chapter pill */}
            <div
              onClick={(e) => e.stopPropagation()}
              onPointerDownCapture={revealControls}
              onPointerEnter={onControlsPointerEnter}
              onPointerLeave={onControlsPointerLeave}
              onFocusCapture={onControlsFocusCapture}
              onBlurCapture={onControlsBlurCapture}
              className={`flex min-w-0 items-center gap-0 @[520px]:gap-1 ${
                hudShown ? "pointer-events-auto" : "pointer-events-none"
              }`}
            >
              <button
                type="button"
                onClick={() => togglePlay(false)}
                aria-label={playing ? "Pause" : "Play"}
                className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white transition hover:bg-white/15"
              >
                {playing ? <BsPauseFill size={22} /> : <BsPlayFill size={22} className="ml-0.5" />}
              </button>

              {!isMiniplayer && hasPrev && onPrevEpisode && (
                <button
                  type="button"
                  onClick={onPrevEpisode}
                  aria-label="Previous episode"
                  title="Previous episode (Shift+P)"
                  className="press hidden h-11 w-11 shrink-0 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white @[680px]:flex"
                >
                  <BsSkipStartFill size={18} />
                </button>
              )}

              {!isMiniplayer && hasNext && onNextEpisode && (
                <button
                  type="button"
                  onClick={onNextEpisode}
                  aria-label="Next episode"
                  title="Next episode (Shift+N)"
                  className="press hidden h-11 w-11 shrink-0 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white @[680px]:flex"
                >
                  <BsSkipEndFill size={18} />
                </button>
              )}

              {!isMiniplayer && (
                <button
                  type="button"
                  onClick={() => seekBy(-playbackPrefs.seekStep)}
                  aria-label={`Rewind ${playbackPrefs.seekStep} seconds`}
                  title={`Rewind ${playbackPrefs.seekStep}s`}
                  className="press hidden h-11 w-11 shrink-0 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white @[520px]:flex"
                >
                  <BsArrowCounterclockwise size={16} />
                </button>
              )}

              {!isMiniplayer && (
                <button
                  type="button"
                  onClick={() => seekBy(playbackPrefs.seekStep)}
                  aria-label={`Forward ${playbackPrefs.seekStep} seconds`}
                  title={`Forward ${playbackPrefs.seekStep}s`}
                  className="press hidden h-11 w-11 shrink-0 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white @[520px]:flex"
                >
                  <BsArrowClockwise size={16} />
                </button>
              )}

              {/* Volume cluster */}
              <div className="group/vol flex items-center">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? "Unmute" : "Mute"}
                  className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white/90 transition hover:bg-white/15 hover:text-white"
                >
                  {muted || volume === 0 ? <BsVolumeMuteFill size={18} /> : <BsVolumeUpFill size={18} />}
                </button>
                <div className="hidden w-0 overflow-hidden transition-[width] duration-200 group-hover/vol:w-20 group-active/vol:w-20 group-focus-within/vol:w-20 group-focus-within/vol:overflow-visible @[520px]:flex @[520px]:items-center">
                  <input
                    ref={volumeInputRef}
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    defaultValue={muted ? 0 : volume}
                    aria-label="Volume"
                    onPointerDown={() => {
                      volumeDragActiveRef.current = true;
                    }}
                    onPointerUp={commitVolumeDrag}
                    onPointerCancel={commitVolumeDrag}
                    onLostPointerCapture={commitVolumeDrag}
                    onBlur={commitVolumeDrag}
                    onChange={(e) => changeVolume(Number(e.target.value))}
                    className="mx-1.5 h-7 w-16 cursor-pointer accent-[var(--accent)]"
                  />
                </div>
              </div>

              {/* Clickable Timecode (isolated clock subscriber) */}
              <PlayerClockReadout clockStore={clockStore} duration={duration} />

              {/* YouTube Active Chapter Pill (isolated clock subscriber) */}
              {!isMiniplayer && (
                <PlayerChapterPill
                  clockStore={clockStore}
                  chapters={chapters}
                  onToggleChaptersMenu={handleToggleChaptersMenu}
                />
              )}
            </div>

            {/* Right cluster: Autoplay switch, CC, Audio, Servers, Settings, Miniplayer, Theater, PiP, Fullscreen */}
            <div
              onClick={(e) => e.stopPropagation()}
              onPointerDownCapture={revealControls}
              onPointerEnter={onControlsPointerEnter}
              onPointerLeave={onControlsPointerLeave}
              onFocusCapture={onControlsFocusCapture}
              onBlurCapture={onControlsBlurCapture}
              className={`flex shrink-0 items-center gap-0 @[520px]:gap-1 ${
                hudShown ? "pointer-events-auto" : "pointer-events-none"
              }`}
            >
              {/* YouTube Autoplay Next Switch */}
              {!isMiniplayer && onToggleAutoNext && typeof autoNext === "boolean" && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoNext}
                  onClick={() => {
                    onToggleAutoNext();
                    flashBadge(autoNext ? "Autoplay off" : "Autoplay on", "center");
                  }}
                  aria-label={autoNext ? "Autoplay is on" : "Autoplay is off"}
                  title={autoNext ? "Autoplay next episode is on" : "Autoplay next episode is off"}
                  className="press hidden h-11 min-w-11 items-center justify-center rounded-full px-2 transition hover:bg-white/15 @[860px]:flex"
                >
                  <span
                    className={`relative inline-flex h-4 w-8 items-center rounded-full transition-colors ${
                      autoNext ? "bg-[var(--accent)]/60" : "bg-white/25"
                    }`}
                  >
                    <span
                      className={`flex h-4 w-4 items-center justify-center rounded-full bg-white text-[#0b1224] shadow transition-transform ${
                        autoNext ? "translate-x-4" : "translate-x-0"
                      }`}
                    >
                      {autoNext ? <BsPlayFill size={10} className="ml-0.5" /> : <BsPauseFill size={10} />}
                    </span>
                  </span>
                </button>
              )}

              {/* Subtitles / CC */}
              {!isMiniplayer && (
                <button
                  type="button"
                  onClick={() => toggleMenuExclusive("cc")}
                  aria-label="Subtitles and captions"
                  aria-expanded={menu === "cc"}
                  className={`press flex h-11 w-11 shrink-0 items-center justify-center gap-1.5 rounded-full text-[12px] font-semibold transition whitespace-nowrap active:bg-white/20 @[1060px]:w-auto @[1060px]:min-w-11 @[1060px]:px-2.5 ${
                    menu === "cc"
                      ? "bg-white/22 text-white"
                      : activeTrackUrl !== "off"
                        ? "text-[var(--accent)] hover:bg-white/15"
                        : "text-white/85 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  {activeTrackUrl !== "off" ? <BsBadgeCcFill size={17} /> : <BsBadgeCc size={17} />}
                  <span className="hidden @[1060px]:inline">CC</span>
                </button>
              )}

              {/* Audio & Sub/Dub Language Switcher */}
              {!isMiniplayer && ((hasBothTracks && onSelectLang) || audioTracks.length > 1) && (
                <button
                  type="button"
                  onClick={() => toggleMenuExclusive("audio")}
                  aria-label="Audio and language"
                  aria-expanded={menu === "audio"}
                  title="Audio & Sub/Dub"
                  className={`press flex h-11 w-11 shrink-0 items-center justify-center gap-1.5 rounded-full text-[12px] font-semibold transition whitespace-nowrap active:bg-white/20 @[520px]:w-auto @[520px]:min-w-11 @[520px]:px-2.5 ${
                    menu === "audio"
                      ? "bg-white/22 text-white"
                      : switchingLang
                        ? "text-[var(--accent)] hover:bg-white/15"
                        : "text-white/90 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  {switchingLang ? (
                    <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/25 border-t-[var(--accent)]" />
                  ) : (
                    <BsSoundwave size={15} />
                  )}
                  <span className="hidden uppercase @[520px]:inline">{lang}</span>
                </button>
              )}

              {/* Direct Server Switcher (hidden below 460px to prevent narrow mobile overflow; always accessible inside Settings) */}
              {!isMiniplayer && onSelectServer && (
                <button
                  type="button"
                  onClick={() => toggleMenuExclusive("servers")}
                  aria-label="Switch streaming server"
                  aria-expanded={menu === "servers"}
                  title="Switch ad-free server"
                  className={`press hidden h-11 w-11 shrink-0 items-center justify-center gap-1.5 rounded-full text-[12px] font-semibold transition whitespace-nowrap active:bg-white/20 @[460px]:flex @[1060px]:w-auto @[1060px]:min-w-11 @[1060px]:px-2.5 ${
                    menu === "servers"
                      ? "bg-white/22 text-white"
                      : "text-white/90 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  <BsHddStack size={15} />
                  <span className="hidden @[1060px]:inline">{sourceLabel ?? "Server"}</span>
                </button>
              )}

              {/* 1-Tap HyperRes-2× Player-Bar Control */}
              {!isMiniplayer && !audioOnlyMode && (
                <button
                  type="button"
                  data-testid="hyperres-pill"
                  aria-pressed={anime4kPreset !== "off"}
                  aria-label={`HyperRes-2x: ${ANIME4K_PRESET_CONFIGS[anime4kPreset]?.label ?? anime4kPreset}`}
                  title={
                    anime4kPreset !== "off"
                      ? `HyperRes-2× (${ANIME4K_PRESET_CONFIGS[anime4kPreset]?.label}) • ${formatHyperResTelemetryHud({ preset: anime4kStatus.effectivePreset ?? anime4kPreset, backend: anime4kStatus.backend, srcHeight: anime4kStatus.srcHeight ?? 0, outHeight: anime4kStatus.outHeight ?? 0, frameTimeMs: anime4kStatus.lastFrameTimeMs ?? null, drsBypassed: Boolean(anime4kStatus.drsBypassed), drsScaled: Boolean(anime4kStatus.drsScaled), scaleRegime: anime4kStatus.scaleRegime, tainted: anime4kStatus.tainted, contextLost: anime4kStatus.contextLost })} • Press U to cycle`
                      : "Enable HyperRes-2× (U)"
                  }
                  onClick={() => {
                    const next = anime4kPreset === "off" ? "auto" : handleCycleHyperResPreset();
                    if (anime4kPreset === "off") {
                      setAnime4kPreset("auto");
                    }
                    const label = ANIME4K_PRESET_CONFIGS[next]?.label ?? next;
                    flashBadge(`HyperRes-2×: ${label}`, "center");
                  }}
                  className={`press relative flex h-11 w-11 shrink-0 items-center justify-center gap-1 rounded-full text-[12.5px] font-bold leading-none tracking-[-0.02em] transition whitespace-nowrap hover:bg-white/15 active:bg-white/20 @[1060px]:w-auto @[1060px]:min-w-11 @[1060px]:px-2.5 ${
                    anime4kPreset !== "off"
                      ? "text-[var(--accent)]"
                      : "text-white/85 hover:text-white"
                  }`}
                >
                  <span
                    className={
                      anime4kPreset !== "off"
                        ? "drop-shadow-[0_0_6px_rgba(182,202,255,0.45)]"
                        : undefined
                    }
                  >
                    2×
                  </span>
                  <span className="hidden text-[11.5px] font-semibold tracking-normal @[1060px]:inline">
                    {anime4kPreset === "off"
                      ? "AI"
                      : ANIME4K_PRESET_CONFIGS[anime4kPreset]?.label ?? "AI"}
                  </span>
                  {anime4kPreset !== "off" && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute bottom-[9px] left-0 right-0 mx-auto h-[2px] w-3.5 rounded-full bg-[var(--accent)] shadow-[0_0_6px_rgba(182,202,255,0.75)] @[1060px]:w-6"
                    />
                  )}
                </button>
              )}

              {/* Player Settings (YouTube Gear: Quality, Speed, Chapters, Stable Vol, Ambient, Loop, Audio Boost, Fit, Sleep, Stats) */}
              {!isMiniplayer && (
                <button
                  type="button"
                  onClick={() => toggleMenuExclusive("tools")}
                  aria-label="Player tools and settings"
                  aria-expanded={menu === "tools"}
                  title="Settings"
                  className={`press flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition active:bg-white/20 ${
                    menu === "tools"
                      ? "bg-white/22 text-white"
                      : audioBoost > 1 || stableVolume || loopVideo || sleepTimer !== "off" || pinControls || colorProfile !== "standard" || abLoop.a !== null
                        ? "text-[var(--accent)] hover:bg-white/15"
                        : "text-white/90 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  <BsSliders size={15} />
                </button>
              )}

              {/* YouTube Miniplayer (I) */}
              {onToggleMiniplayer && !isFullscreen && (
                <button
                  type="button"
                  onClick={() => {
                    onToggleMiniplayer();
                    flashBadge(isMiniplayer ? "Expanded player" : "Miniplayer", "center");
                  }}
                  aria-label={isMiniplayer ? "Expand miniplayer" : "Miniplayer"}
                  title={isMiniplayer ? "Expand (I)" : "Miniplayer (I)"}
                  className={`press h-11 w-11 items-center justify-center rounded-full transition ${
                    isMiniplayer
                      ? "flex bg-white/20 text-[var(--accent)]"
                      : "hidden text-white/85 hover:bg-white/15 hover:text-white @[780px]:flex"
                  }`}
                >
                  <BsWindowStack size={15} />
                </button>
              )}

              {/* YouTube Theater Mode (T) */}
              {!isMiniplayer && onToggleTheater && !isFullscreen && (
                <button
                  type="button"
                  onClick={() => {
                    onToggleTheater();
                    flashBadge(isTheater ? "Default view" : "Theater mode", "center");
                  }}
                  aria-label={isTheater ? "Default view" : "Theater mode"}
                  title={isTheater ? "Default view (T)" : "Theater mode (T)"}
                  className={`press h-11 w-11 items-center justify-center rounded-full transition ${
                    isTheater
                      ? "flex bg-white/20 text-[var(--accent)]"
                      : "hidden text-white/85 hover:bg-white/15 hover:text-white @[780px]:flex"
                  }`}
                >
                  <BsAspectRatio size={16} />
                </button>
              )}

              {/* Picture in Picture */}
              {!isMiniplayer && pipSupported && (
                <button
                  type="button"
                  onClick={togglePip}
                  aria-pressed={isPip}
                  aria-label={isPip ? "Exit picture in picture" : "Picture in picture"}
                  title={isPip ? "Exit picture in picture" : "Picture in picture"}
                  className={`press hidden h-11 w-11 items-center justify-center rounded-full transition @[780px]:flex ${
                    isPip
                      ? "bg-white/20 text-[var(--accent)]"
                      : "text-white/85 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  <BsPip size={15} />
                </button>
              )}

              {/* Fullscreen / Landscape */}
              <button
                type="button"
                onClick={handleFullscreen}
                aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
                title={isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
                className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white transition hover:bg-white/15 active:bg-white/20"
              >
                {isFullscreen ? <BsFullscreenExit size={16} /> : <BsFullscreen size={16} />}
              </button>
            </div>
          </div>
        </div>
      </div>
      )}

      {/* Unclipped Modular Menus (Hoisted out of bottom-dock stacking context to z-[50]) */}
      {menu !== null && (
        <Suspense fallback={null}>
          <PlayerMenus
            menu={menu}
            isFullscreen={isFullscreen}
            playerContainerRef={containerRef}
            fallbackFocusRef={containerRef}
            onClose={handleCloseMenu}
            onSelectMenu={setMenu}
            safeTracks={safeTracks}
            customSubTrack={customSubTrack}
            activeTrackUrl={activeTrackUrl}
            onSelectTrack={setActiveTrackUrl}
            onTriggerLocalSub={handleTriggerLocalSub}
            subtitlesPrefs={subtitlesPrefs}
            subtitleOffset={sessionSubOffset}
            onAdjustSubtitleOffset={adjustSubtitleOffset}
            onResetSubtitleOffset={resetSubtitleOffset}
            onUpdateSubtitles={setSubtitlesPrefs}
            onApplySubPreset={applySubtitlePreset}
            lang={lang}
            hasBothTracks={hasBothTracks}
            switchingLang={switchingLang}
            onSelectLang={onSelectLang}
            audioTracks={audioTracks}
            activeAudioTrack={activeAudioTrack}
            onSelectAudioTrack={chooseAudioTrack}
            audioMastering={audioPrefs}
            onToggleAudioMastering={handleToggleAudioMastering}
            flashGuard={performancePrefs.flashGuard}
            onToggleFlashGuard={() => {
              const next = !performancePrefs.flashGuard;
              setPerformancePrefs({ flashGuard: next });
              flashBadge(next ? "Flash Guard on" : "Flash Guard off", "center");
            }}
            hypeHeatmap={performancePrefs.hypeHeatmap}
            onToggleHypeHeatmap={() => {
              const next = !performancePrefs.hypeHeatmap;
              setPerformancePrefs({ hypeHeatmap: next });
              flashBadge(next ? "Hype Curve on" : "Hype Curve off", "center");
            }}
            watchPartyActive={Boolean(partyCode)}
            watchPartyUnreadCount={partyUnreadChat}
            onOpenWatchParty={() => {
              closeAllOverlays();
              setWatchPartyOpen(true);
            }}
            autoTranslateLang={autoTranslateLang}
            autoTranslateNotice={autoTranslateNotice}
            translatingSubs={translatingSubs}
            onAutoTranslateSubs={handleAutoTranslateSubs}
            onResetTranslatedSubs={handleResetTranslatedSubs}
            onOpenQuoteCardMaker={() => {
              closeAllOverlays();
              setQuoteCardOpen(true);
            }}
            audioOnlyMode={audioOnlyMode}
            onToggleAudioOnlyMode={() => {
              setAudioOnlyMode((prev) => {
                const next = !prev;
                flashBadge(next ? "Audio-Only Mode on" : "Video restored", "center");
                return next;
              });
            }}
            onOpenCompanionRemote={() => {
              closeAllOverlays();
              setCompanionRemoteOpen(true);
            }}
            remotePlaybackLabel={
              remotePlaybackCap.supported && remoteDeviceAvailable
                ? remotePlaybackCap.label
                : null
            }
            onPromptRemotePlayback={
              remotePlaybackCap.supported ? handlePromptRemotePlayback : undefined
            }
            onOpenExternalPlayer={
              externalPlayerSupported ? handleOpenExternalPlayer : undefined
            }
            onLaunchNativeAndroidPlayer={
              nativeAndroidPlayerSupported ? handleLaunchNativeAndroidPlayer : undefined
            }
            anime4kPreset={anime4kPreset}
            onChangeAnime4kPreset={setAnime4kPreset}
            anime4kSplit={anime4kSplit}
            onChangeAnime4kSplit={setAnime4kSplit}
            anime4kBackend={anime4kStatus.backend}
            anime4kTainted={anime4kStatus.tainted}
            anime4kContextLost={anime4kStatus.contextLost}
            anime4kThermalThrottled={Boolean(anime4kStatus.thermalThrottled)}
            anime4kLoupeEnabled={anime4kLoupe.enabled}
            onToggleAnime4kLoupe={handleToggleHyperResLoupe}
            anime4kPresetSource={resolvedHyperRes.source}
            anime4kHasPerAnimeOverride={hasPerAnimeHyperResOverride}
            anime4kCanSavePerAnime={Boolean(animeId)}
            onToggleAnime4kPerAnimeOverride={handleToggleHyperResPerAnimeOverride}
            anime4kSrcHeight={anime4kStatus.srcHeight}
            anime4kOutHeight={anime4kStatus.outHeight}
            anime4kFrameTimeMs={anime4kStatus.lastFrameTimeMs}
            anime4kDrsBypassed={Boolean(anime4kStatus.drsBypassed)}
            anime4kDrsScaled={Boolean(anime4kStatus.drsScaled)}
            anime4kScaleRegime={anime4kStatus.scaleRegime}
            anime4kEffectivePreset={anime4kStatus.effectivePreset}
            onOpenImmersionStudio={() => {
              closeAllOverlays();
              setImmersionOpen(true);
            }}
            onOpenSpoilerSafeRecap={() => {
              closeAllOverlays();
              setRecapOpen(true);
            }}
            onOpenTranslateFrame={() => {
              closeAllOverlays();
              setSignLensOpen(true);
            }}
            onSelectServer={onSelectServer}
            serverMode={serverMode}
            sourceId={sourceId}
            backupCount={backupCount}
            levels={levels}
            selectedLevel={selectedLevel}
            activeHeight={activeHeight}
            onChooseQuality={chooseQuality}
            speed={speed}
            speedSteps={SPEED_STEPS}
            onChooseSpeed={chooseSpeed}
            chapters={chapters}
            clockStore={clockStore}
            onJumpToChapter={handleJumpToChapter}
            loopVideo={loopVideo}
            onToggleLoopVideo={toggleLoopVideo}
            autoNext={autoNext}
            onToggleAutoNext={
              onToggleAutoNext && typeof autoNext === "boolean"
                ? () => {
                    onToggleAutoNext();
                    flashBadge(autoNext ? "Autoplay off" : "Autoplay on", "center");
                  }
                : undefined
            }
            ambientMode={effectiveAmbient}
            onToggleAmbientMode={handleToggleAmbientMenu}
            stableVolume={stableVolume}
            onToggleStableVolume={toggleStableVolume}
            isTheater={isTheater}
            onToggleTheater={onToggleTheater}
            isMiniplayer={isMiniplayer}
            onToggleMiniplayer={onToggleMiniplayer}
            pipSupported={pipSupported}
            isPip={isPip}
            onTogglePip={togglePip}
            audioBoost={audioBoost}
            onChangeAudioBoost={handleAudioBoost}
            fitMode={fitMode}
            onChangeFitMode={handleChangeFitMode}
            colorProfile={colorProfile}
            onChangeColorProfile={handleChangeColorProfile}
            abLoop={abLoop}
            onCycleAbLoop={cycleAbLoop}
            onClearAbLoop={clearAbLoop}
            onStepFrame={stepFrame}
            sleepTimer={sleepTimer}
            sleepEndsAt={sleepEndsAt}
            onChangeSleepTimer={handleSleepTimer}
            pinControls={pinControls}
            onTogglePinControls={handleTogglePinControls}
            showStats={showStats}
            onToggleStats={handleToggleStats}
            onShowShortcuts={handleShowShortcuts}
            onScreenshot={captureScreenshot}
            screenshotBurnSubs={screenshotBurnSubs}
            onToggleScreenshotBurnSubs={handleToggleScreenshotBurnSubs}
            onSkipOpening={duration > 120 ? skipOpening : undefined}
            playbackPrefs={playbackPrefs}
            onUpdatePlayback={setPlaybackPrefs}
          />
        </Suspense>
      )}

      {/* Strictly Lazy-Loaded Serverless Liquid Watch Party Drawer (Anime Club Mode) */}
      {!isAndroidPip && watchPartyOpen && (
        <Suspense fallback={null}>
          <WatchPartyDrawer
            open={watchPartyOpen}
            onClose={() => setWatchPartyOpen(false)}
            isFullscreen={isFullscreen}
            playerContainerRef={containerRef}
            fallbackFocusRef={containerRef}
            status={partyStatus}
            statusReason={partyReason}
            roomCode={partyCode}
            role={partyRole}
            participants={partyParticipants}
            onCreateRoom={handleCreateWatchParty}
            onJoinRoom={handleJoinWatchParty}
            onLeaveRoom={handleLeaveWatchParty}
            onSendReaction={handleSendPartyReaction}
            onCopyInviteLink={handleCopyPartyInvite}
            controlMode={partyControlMode}
            onChangeControlMode={handleChangePartyControlMode}
            queue={partyQueue}
            onAddQueueItem={handleAddPartyQueueItem}
            onRemoveQueueItem={handleRemovePartyQueueItem}
            onPlayNextFromQueue={handlePlayNextFromPartyQueue}
            currentAnimeId={animeId}
            currentAnimeTitle={animeTitle || title}
            nextEpisodeNumber={nextEpisodeNumber}
            chatMessages={partyChat}
            unreadChatCount={partyUnreadChat}
            onMarkChatRead={() => setPartyUnreadChat(0)}
            onSendChat={handleSendPartyChat}
            activePoll={partyPoll}
            onCreatePoll={handleCreatePartyPoll}
            onVotePoll={handleVotePartyPoll}
            onClearPoll={handleClearPartyPoll}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded Wave C Quote & Reaction Card Maker Modal */}
      {!isAndroidPip && quoteCardOpen && (
        <Suspense fallback={null}>
          {(() => {
            const { anime4kCanvas, assCanvas } = findCompositorCanvases();
            return (
              <QuoteCardMakerModal
                open={quoteCardOpen}
                onClose={() => setQuoteCardOpen(false)}
                video={activeVideoElement}
                anime4kCanvas={anime4kCanvas}
                captureAnime4KFrame={anime4kCaptureFrameRef.current}
                assCanvas={assCanvas}
                animeTitle={animeTitle || title}
                episodeLabel={episodeNumber ? `Episode ${episodeNumber}` : title}
                timestampSec={clockStore.getCurrentTime()}
                initialQuote={
                  cues.find((c) => {
                    const t = clockStore.getCurrentTime() - sessionSubOffset;
                    return t >= c.start && t <= c.end;
                  })?.text ?? ""
                }
              />
            );
          })()}
        </Suspense>
      )}

      {/* Lazy-Loaded Wave C Phone-as-TV Companion Remote Drawer */}
      {!isAndroidPip && companionRemoteOpen && (
        <Suspense fallback={null}>
          <CompanionRemoteDrawer
            open={companionRemoteOpen}
            onClose={() => setCompanionRemoteOpen(false)}
            currentAnimeTitle={animeTitle || title}
            currentEpisode={episodeNumber ?? 1}
            currentAnimeId={animeId}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded Portaled Keyboard Shortcuts Cheat-Sheet Modal (? key) */}
      {!isAndroidPip && showShortcuts && (
        <Suspense fallback={null}>
          <PlayerShortcutsModal
            seekStep={playbackPrefs.seekStep}
            isFullscreen={isFullscreen}
            playerContainerRef={containerRef}
            fallbackFocusRef={containerRef}
            onClose={handleCloseShortcuts}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded Wave 2B Track 3 Immersion Studio Drawer */}
      {!isAndroidPip && immersionOpen && (
        <Suspense fallback={null}>
          <ImmersionStudioDrawer
            open={immersionOpen}
            onClose={() => setImmersionOpen(false)}
            animeTitle={title}
            episodeNumber={episodeNumber ?? undefined}
            currentTimeSeconds={clockStore.getCurrentTime()}
            primaryCues={cues}
            smartSpeedConfig={smartSpeedConfig ?? { enabled: false, baseSpeed: speed }}
            onChangeSmartSpeedConfig={setSmartSpeedConfig}
            selectedStageToken={stageImmersionToken}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded Wave 2B Track 3 Spoiler-Safe Recap & Pause-Time Cast Sheet */}
      {!isAndroidPip && recapOpen && (
        <Suspense fallback={null}>
          <SpoilerSafeRecapSheet
            open={recapOpen}
            onClose={() => setRecapOpen(false)}
            seriesData={
              recapSeriesData ?? {
                seriesId: episodeKey || title,
                seriesTitle: title,
                episodes: [],
                characters: [],
              }
            }
            currentEpisode={episodeNumber ?? 1}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded Wave 3 AI Sign Lens ("Translate Frame") Modal */}
      {!isAndroidPip && signLensOpen && (
        <Suspense fallback={null}>
          <TranslateFrameLensModal
            open={signLensOpen}
            onClose={() => setSignLensOpen(false)}
            video={activeVideoElement}
            episodeKey={episodeKey}
            timestampSec={clockStore.getCurrentTime()}
          />
        </Suspense>
      )}
    </div>
  );
}
