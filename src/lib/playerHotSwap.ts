// ─────────────────────────────────────────────────────────────
//  In-place Player Hot-Swap, Multi-Audio Track Normalization,
//  and Alternate-Language Prefetch Gating
//
//  Pure, React-free helpers used by NativePlayer and WatchAnime
//  so every state-preservation and audio-track rule is unit-tested.
// ─────────────────────────────────────────────────────────────

export interface PlaybackSwapSnapshot {
  currentTime: number;
  playbackRate: number;
  paused: boolean;
}

export interface PlaybackSwapRestore {
  currentTime: number;
  playbackRate: number;
  shouldAutoplay: boolean;
}

export interface AudioTrackOption {
  id: number;
  label: string;
  lang?: string;
}

export interface HlsAudioTrackLike {
  id?: number;
  name?: string;
  lang?: string;
  default?: boolean;
  autoselect?: boolean;
  groupId?: string;
}

export interface NativeAudioTrackLike {
  id?: string;
  label?: string;
  language?: string;
  enabled: boolean;
}

export interface NativeAudioTrackListLike {
  readonly length: number;
  readonly [index: number]: NativeAudioTrackLike;
  addEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

const MIN_RATE = 0.25;
const MAX_RATE = 2;

function clampRate(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 1;
  return Math.min(MAX_RATE, Math.max(MIN_RATE, rate));
}

export function capturePlaybackSwapSnapshot(
  video: Pick<HTMLVideoElement, "currentTime" | "playbackRate" | "paused"> | null | undefined,
  fallbackTime = 0,
  fallbackRate = 1
): PlaybackSwapSnapshot {
  const rawTime =
    video && Number.isFinite(video.currentTime) && video.currentTime > 0
      ? video.currentTime
      : Number.isFinite(fallbackTime) && fallbackTime > 0
        ? fallbackTime
        : 0;
  const rawRate =
    video && Number.isFinite(video.playbackRate) && video.playbackRate > 0
      ? video.playbackRate
      : fallbackRate;
  return {
    currentTime: rawTime,
    playbackRate: clampRate(rawRate),
    paused: Boolean(video?.paused),
  };
}

export function resolveHotSwapRestore(
  snapshot: PlaybackSwapSnapshot,
  duration?: number | null
): PlaybackSwapRestore {
  let targetTime = Number.isFinite(snapshot.currentTime) && snapshot.currentTime > 0 ? snapshot.currentTime : 0;
  if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
    const maxSeek = Math.max(0, duration - 0.5);
    targetTime = Math.min(targetTime, maxSeek);
  }
  return {
    currentTime: targetTime,
    playbackRate: clampRate(snapshot.playbackRate),
    shouldAutoplay: !snapshot.paused,
  };
}

function formatAudioTrackLabel(name: string | undefined, lang: string | undefined, index: number): string {
  const cleanName = (name ?? "").trim();
  const cleanLang = (lang ?? "").trim();
  if (cleanName) return cleanName;
  if (cleanLang) return cleanLang.toUpperCase();
  return `Track ${index + 1}`;
}

export function normalizeHlsAudioTracks(
  tracks: readonly HlsAudioTrackLike[] | null | undefined
): AudioTrackOption[] {
  if (!tracks || tracks.length === 0) return [];
  return tracks.map((track, index) => {
    const id = typeof track.id === "number" && Number.isFinite(track.id) ? track.id : index;
    const lang = track.lang?.trim() || undefined;
    return {
      id,
      label: formatAudioTrackLabel(track.name, lang, index),
      lang,
    };
  });
}

export function normalizeNativeAudioTracks(
  trackList: NativeAudioTrackListLike | null | undefined
): { tracks: AudioTrackOption[]; activeIndex: number } {
  if (!trackList || !trackList.length) {
    return { tracks: [], activeIndex: -1 };
  }
  const tracks: AudioTrackOption[] = [];
  let activeIndex = -1;
  for (let i = 0; i < trackList.length; i += 1) {
    const item = trackList[i];
    if (!item) continue;
    const lang = item.language?.trim() || undefined;
    tracks.push({
      id: i,
      label: formatAudioTrackLabel(item.label, lang, i),
      lang,
    });
    if (item.enabled && activeIndex === -1) {
      activeIndex = i;
    }
  }
  return { tracks, activeIndex };
}

export interface AlternatePrefetchGate {
  hasBothTracks: boolean;
  altEpisodeMatches: boolean;
  online: boolean;
  saveData: boolean;
}

export function shouldPrefetchAlternateLang(gate: AlternatePrefetchGate): boolean {
  return Boolean(gate.hasBothTracks && gate.altEpisodeMatches && gate.online && !gate.saveData);
}
