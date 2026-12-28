import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BsCameraVideoFill,
  BsDownload,
  BsFillPauseFill,
  BsFillPlayFill,
  BsMusicNoteBeamed,
  BsSkipEndFill,
  BsSkipStartFill,
  BsVolumeMuteFill,
  BsVolumeUpFill,
} from "react-icons/bs";
import SectionHeader from "./SectionHeader";
import { createAbortController } from "@/lib/browserCompat";
import {
  fetchPlayableThemes,
  isValidYoutubeId,
  type PlayableThemeTrack,
  type ThemeKind,
} from "@/lib/themeSongs";
import { apiUrl } from "@/lib/apiOrigin";
import { saveBlobAsync } from "@/lib/download";
import useToasts from "@/lib/toast";
import type { ThemeSong } from "@/server/allanime";

interface ThemeSongsSectionProps {
  malId?: number | null;
  title: string;
  englishName?: string | null;
  nativeName?: string | null;
  poster?: string;
  themes: ThemeSong[];
}

/* ── Minimal YouTube IFrame API types ─────────────────────────────────────── */

interface YTPlayerInstance {
  loadVideoById(videoId: string): void;
  playVideo(): void;
  pauseVideo(): void;
  stopVideo(): void;
  seekTo(seconds: number, allowSeekAhead?: boolean): void;
  mute(): void;
  unMute(): void;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  destroy(): void;
}

interface YTNamespace {
  Player: new (
    element: HTMLElement,
    options: {
      host?: string;
      videoId: string;
      width?: string | number;
      height?: string | number;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (event: { target: YTPlayerInstance }) => void;
        onStateChange?: (event: { data: number; target: YTPlayerInstance }) => void;
        onError?: (event: { data: number }) => void;
      };
    }
  ) => YTPlayerInstance;
  PlayerState: {
    ENDED: number;
    PLAYING: number;
    PAUSED: number;
    BUFFERING: number;
  };
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<YTNamespace> | null = null;

function loadYouTubeIframeApi(): Promise<YTNamespace> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("No window"));
  }
  if (window.YT?.Player) {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise<YTNamespace>((resolve, reject) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    const timeout = window.setTimeout(() => {
      ytApiPromise = null;
      reject(new Error("YouTube player API timeout"));
    }, 10_000);

    window.onYouTubeIframeAPIReady = () => {
      window.clearTimeout(timeout);
      prevReady?.();
      if (window.YT?.Player) {
        resolve(window.YT);
      } else {
        ytApiPromise = null;
        reject(new Error("YouTube API missing Player"));
      }
    };

    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://www.youtube.com/iframe_api"]'
    );
    if (!existing) {
      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.async = true;
      script.onerror = () => {
        window.clearTimeout(timeout);
        ytApiPromise = null;
        reject(new Error("Failed to load YouTube IFrame API"));
      };
      document.head.appendChild(script);
    }
  });

  return ytApiPromise;
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function themeDownloadEndpoint(
  song: PlayableThemeTrack,
  animeTitle: string,
  inline = false
): string {
  const qs = new URLSearchParams({
    title: song.title,
    artist: song.artist || "",
    anime: animeTitle,
  });
  if (inline) qs.set("inline", "1");
  return apiUrl(`/api/theme-download?${qs.toString()}`);
}

function parseFilenameFromHeader(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8Match = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1]).trim() || fallback;
    } catch {
      // fall through
    }
  }
  const asciiMatch = header.match(/filename="([^"]+)"/i);
  if (asciiMatch?.[1]) return asciiMatch[1].trim() || fallback;
  return fallback;
}

function fallbackSongFilename(song: PlayableThemeTrack): string {
  const stem = `${song.title}${song.artist && song.artist !== "Original Soundtrack" ? ` - ${song.artist}` : ""}`
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
  return `${stem || "Anime Theme"}.m4a`;
}

const KIND_LABEL: Record<ThemeKind, string> = {
  opening: "OP",
  ending: "ED",
  ost: "OST",
};

const ThemeSongsSection: React.FC<ThemeSongsSectionProps> = ({
  malId,
  title,
  englishName,
  nativeName,
  poster,
  themes,
}) => {
  const sectionRef = useRef<HTMLElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayerInstance | null>(null);
  const ytReadyRef = useRef(false);
  const pollTimerRef = useRef<number | null>(null);
  const tracksRef = useRef<PlayableThemeTrack[]>([]);
  const activeTrackRef = useRef<PlayableThemeTrack | null>(null);
  const ytMirrorIndexRef = useRef(0);
  const autoSkipCountRef = useRef(0);
  const mutedRef = useRef(false);
  const playTrackRef = useRef<(track: PlayableThemeTrack, isAutoAdvance?: boolean) => void>(
    () => undefined
  );

  const [tracks, setTracks] = useState<PlayableThemeTrack[]>([]);
  const [loading, setLoading] = useState(true);
  const [nearViewport, setNearViewport] = useState(
    () => typeof window === "undefined" || typeof IntersectionObserver === "undefined"
  );
  const [filter, setFilter] = useState<"all" | ThemeKind>("all");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [showVideo, setShowVideo] = useState(false);
  const [audioSourceMode, setAudioSourceMode] = useState<"youtube" | "m4a" | "direct">("youtube");
  const [audioError, setAudioError] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const animeLabel = englishName || title;
  tracksRef.current = tracks;
  mutedRef.current = muted;

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const destroyYouTube = useCallback(() => {
    stopPolling();
    ytReadyRef.current = false;
    if (ytPlayerRef.current) {
      try {
        ytPlayerRef.current.destroy();
      } catch {
        // ignore teardown errors
      }
      ytPlayerRef.current = null;
    }
  }, [stopPolling]);

  const stopHtmlAudio = useCallback(() => {
    const audio = audioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.ontimeupdate = null;
      audio.onloadedmetadata = null;
      audio.onplay = null;
      audio.onpause = null;
      audio.pause();
      audioRef.current = null;
    }
  }, []);

  const stopAll = useCallback(() => {
    stopHtmlAudio();
    destroyYouTube();
    setPlaying(false);
    setBuffering(false);
  }, [stopHtmlAudio, destroyYouTube]);

  useEffect(() => {
    if (nearViewport) return;
    const node = sectionRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNearViewport(true);
          io.disconnect();
        }
      },
      { rootMargin: "320px 0px" }
    );
    io.observe(node);
    return () => io.disconnect();
  }, [nearViewport, malId, title]);

  useEffect(() => {
    stopAll();
    setActiveId(null);
    setCurrentTime(0);
    setDuration(0);
    setAudioError(null);
    setShowVideo(false);
    setAudioSourceMode("youtube");

    if (!nearViewport) {
      setLoading(true);
      return;
    }

    let alive = true;
    const controller = createAbortController();
    setLoading(true);

    fetchPlayableThemes(
      { malId, title, englishName, nativeName, existing: themes },
      controller.signal
    )
      .then((list) => {
        if (!alive) return;
        setTracks(list);
      })
      .catch(() => {
        if (alive) setTracks([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
      controller.abort();
      stopAll();
    };
  }, [nearViewport, malId, title, englishName, nativeName, themes, stopAll]);

  const counts = useMemo(() => {
    let op = 0;
    let ed = 0;
    let ost = 0;
    for (const t of tracks) {
      if (t.kind === "opening") op += 1;
      else if (t.kind === "ending") ed += 1;
      else ost += 1;
    }
    return { all: tracks.length, opening: op, ending: ed, ost };
  }, [tracks]);

  const visibleTracks = useMemo(
    () => (filter === "all" ? tracks : tracks.filter((t) => t.kind === filter)),
    [tracks, filter]
  );

  const activeIndex = useMemo(
    () => tracks.findIndex((t) => t.id === activeId),
    [tracks, activeId]
  );
  const activeTrack = activeIndex >= 0 ? tracks[activeIndex] : null;
  activeTrackRef.current = activeTrack;

  const startYtPolling = useCallback(() => {
    stopPolling();
    pollTimerRef.current = window.setInterval(() => {
      const player = ytPlayerRef.current;
      if (!player || !ytReadyRef.current) return;
      try {
        const t = player.getCurrentTime();
        const d = player.getDuration();
        if (Number.isFinite(t) && t >= 0) setCurrentTime(t);
        if (Number.isFinite(d) && d > 0) setDuration(d);
      } catch {
        // player transitioning
      }
    }, 350);
  }, [stopPolling]);

  const advanceToNext = useCallback((finishedId: string, isAutoAdvance = true) => {
    const list = tracksRef.current;
    const idx = list.findIndex((t) => t.id === finishedId);
    const next = idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
    if (next) {
      playTrackRef.current(next, isAutoAdvance);
    } else {
      setPlaying(false);
      setBuffering(false);
      setCurrentTime(0);
    }
  }, []);

  /**
   * Seamless full-length M4A audio fallback when YouTube embeds are restricted
   * or bot-checked on a network. Streams the complete progressive .m4a song
   * straight into HTMLAudioElement inside the same Now Playing bar.
   */
  const playFullM4aStream = useCallback(
    (track: PlayableThemeTrack, mutedNow: boolean) => {
      destroyYouTube();
      stopHtmlAudio();
      setShowVideo(false);
      setAudioSourceMode("m4a");
      setBuffering(true);
      setAudioError(null);

      const audio = new Audio(themeDownloadEndpoint(track, animeLabel, true));
      audio.muted = mutedNow;
      audio.preload = "auto";
      audioRef.current = audio;

      audio.onloadedmetadata = () => {
        if (audioRef.current !== audio) return;
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          setDuration(audio.duration);
        }
      };
      audio.ontimeupdate = () => {
        if (audioRef.current !== audio) return;
        setCurrentTime(audio.currentTime);
      };
      audio.onplay = () => {
        if (audioRef.current === audio) {
          autoSkipCountRef.current = 0;
          setPlaying(true);
          setBuffering(false);
          setAudioError(null);
        }
      };
      audio.onpause = () => {
        if (audioRef.current === audio) setPlaying(false);
      };
      audio.onended = () => {
        if (audioRef.current !== audio) return;
        autoSkipCountRef.current = 0;
        advanceToNext(track.id, false);
      };
      audio.onerror = () => {
        if (audioRef.current !== audio) return;
        setPlaying(false);
        setBuffering(false);
        if (autoSkipCountRef.current < 2) {
          autoSkipCountRef.current += 1;
          setAudioError("Track unavailable on this mirror — trying next song…");
          window.setTimeout(() => advanceToNext(track.id, true), 450);
        } else {
          setAudioError(
            "Playback is restricted on this network — tap Download M4A or open on YouTube."
          );
        }
      };

      void audio.play().catch(() => {
        if (audioRef.current === audio) {
          setPlaying(false);
          setBuffering(false);
          setAudioError("Tap Play to start full-length M4A audio.");
        }
      });
    },
    [advanceToNext, animeLabel, destroyYouTube, stopHtmlAudio]
  );

  const mountOrLoadYouTube = useCallback(
    (videoId: string, trackId: string, mutedNow: boolean) => {
      setAudioSourceMode("youtube");
      setBuffering(true);

      if (ytPlayerRef.current && ytReadyRef.current) {
        try {
          if (mutedNow) ytPlayerRef.current.mute();
          else ytPlayerRef.current.unMute();
          ytPlayerRef.current.loadVideoById(videoId);
          startYtPolling();
          return;
        } catch {
          destroyYouTube();
        }
      }

      loadYouTubeIframeApi()
        .then((YT) => {
          if (activeTrackRef.current?.id !== trackId) return;
          const hostEl = ytContainerRef.current;
          if (!hostEl) return;

          destroyYouTube();
          hostEl.innerHTML = "";
          const mount = document.createElement("div");
          mount.className = "h-full w-full";
          hostEl.appendChild(mount);

          ytPlayerRef.current = new YT.Player(mount, {
            host: "https://www.youtube.com",
            videoId,
            width: "100%",
            height: "100%",
            playerVars: {
              autoplay: 1,
              playsinline: 1,
              controls: 1,
              rel: 0,
              modestbranding: 1,
              origin: window.location.origin,
            },
            events: {
              onReady: ({ target }) => {
                ytReadyRef.current = true;
                if (mutedNow) target.mute();
                else target.unMute();
                target.playVideo();
                const d = target.getDuration();
                if (Number.isFinite(d) && d > 0) setDuration(d);
                startYtPolling();
              },
              onStateChange: ({ data, target }) => {
                if (data === YT.PlayerState.PLAYING) {
                  autoSkipCountRef.current = 0;
                  setPlaying(true);
                  setBuffering(false);
                  setAudioError(null);
                  const d = target.getDuration();
                  if (Number.isFinite(d) && d > 0) setDuration(d);
                  startYtPolling();
                } else if (data === YT.PlayerState.PAUSED) {
                  setPlaying(false);
                  setBuffering(false);
                } else if (data === YT.PlayerState.BUFFERING) {
                  setBuffering(true);
                } else if (data === YT.PlayerState.ENDED) {
                  autoSkipCountRef.current = 0;
                  setPlaying(false);
                  setBuffering(false);
                  const curId = activeTrackRef.current?.id;
                  if (curId) advanceToNext(curId, false);
                }
              },
              onError: () => {
                const cur = activeTrackRef.current;
                const mirrors = cur?.fallbackYoutubeIds ?? [];
                const nextMirrorIdx = ytMirrorIndexRef.current;
                if (cur && nextMirrorIdx < mirrors.length) {
                  const backupId = mirrors[nextMirrorIdx];
                  ytMirrorIndexRef.current = nextMirrorIdx + 1;
                  if (isValidYoutubeId(backupId)) {
                    setBuffering(true);
                    setAudioError(null);
                    try {
                      ytPlayerRef.current?.loadVideoById(backupId);
                      return;
                    } catch {
                      // fall through
                    }
                  }
                }
                // Automatic full-length M4A audio fallback when YouTube embeds fail
                if (cur) {
                  playFullM4aStream(cur, mutedRef.current);
                  return;
                }
                setPlaying(false);
                setBuffering(false);
              },
            },
          });
        })
        .catch(() => {
          const cur = activeTrackRef.current;
          if (cur) {
            playFullM4aStream(cur, mutedRef.current);
          } else {
            setPlaying(false);
            setBuffering(false);
            setAudioError("Could not start full-song player. Check connection and try again.");
          }
        });
    },
    [advanceToNext, destroyYouTube, playFullM4aStream, startYtPolling]
  );

  const playTrack = useCallback(
    (track: PlayableThemeTrack, isAutoAdvance = false) => {
      if (!isAutoAdvance) autoSkipCountRef.current = 0;
      setAudioError(null);

      // Toggle pause/resume on currently active track
      if (activeId === track.id) {
        if (
          audioSourceMode === "youtube" &&
          isValidYoutubeId(track.youtubeId) &&
          ytPlayerRef.current &&
          ytReadyRef.current
        ) {
          try {
            const state = ytPlayerRef.current.getPlayerState();
            if (state === 1) {
              ytPlayerRef.current.pauseVideo();
            } else {
              ytPlayerRef.current.playVideo();
            }
            return;
          } catch {
            // fall through to fresh load
          }
        }
        if (audioRef.current) {
          if (audioRef.current.paused) {
            void audioRef.current.play().catch(() => setAudioError("Tap Play to start audio."));
          } else {
            audioRef.current.pause();
          }
          return;
        }
      }

      setActiveId(track.id);
      setCurrentTime(0);
      setDuration(track.durationSec ?? 0);
      ytMirrorIndexRef.current = 0;

      // Primary path: Complete full-length YouTube stream (with automatic M4A fallback on error)
      if (isValidYoutubeId(track.youtubeId)) {
        stopHtmlAudio();
        if (ytContainerRef.current) {
          mountOrLoadYouTube(track.youtubeId, track.id, muted);
        } else {
          window.requestAnimationFrame(() => {
            if (activeTrackRef.current?.id === track.id && track.youtubeId) {
              mountOrLoadYouTube(track.youtubeId, track.id, muted);
            }
          });
        }
        return;
      }

      // Secondary path: Direct HTTPS catalog audio URL, with full M4A fallback
      if (track.audioUrl) {
        destroyYouTube();
        stopHtmlAudio();
        setAudioSourceMode("direct");
        const audio = new Audio(track.audioUrl);
        audio.muted = muted;
        audio.preload = "auto";
        audioRef.current = audio;
        let triedRelay = false;

        audio.onloadedmetadata = () => {
          if (audioRef.current !== audio) return;
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            setDuration(audio.duration);
          }
        };
        audio.ontimeupdate = () => {
          if (audioRef.current !== audio) return;
          setCurrentTime(audio.currentTime);
        };
        audio.onplay = () => {
          if (audioRef.current === audio) {
            setPlaying(true);
            setBuffering(false);
          }
        };
        audio.onpause = () => {
          if (audioRef.current === audio) setPlaying(false);
        };
        audio.onended = () => {
          if (audioRef.current !== audio) return;
          advanceToNext(track.id);
        };
        audio.onerror = () => {
          if (audioRef.current !== audio) return;
          if (!triedRelay && track.audioUrl) {
            triedRelay = true;
            audio.src = apiUrl(`/api/media?u=${encodeURIComponent(track.audioUrl)}`);
            void audio.play().catch(() => undefined);
            return;
          }
          playFullM4aStream(track, mutedRef.current);
        };

        void audio.play().catch(() => {
          if (audioRef.current === audio) {
            setPlaying(false);
            setAudioError("Tap Play to start audio.");
          }
        });
        return;
      }

      // Direct full-length M4A audio stream when no YouTube ID was matched
      playFullM4aStream(track, muted);
    },
    [
      activeId,
      advanceToNext,
      audioSourceMode,
      destroyYouTube,
      mountOrLoadYouTube,
      muted,
      playFullM4aStream,
      stopHtmlAudio,
    ]
  );

  playTrackRef.current = playTrack;

  const downloadTrack = useCallback(
    async (song: PlayableThemeTrack) => {
      if (downloadingId === song.id) return;
      setDownloadingId(song.id);
      try {
        const res = await fetch(themeDownloadEndpoint(song, animeLabel, false), {
          credentials: "omit",
        });
        if (!res.ok) {
          let message = "Full audio download isn't available for this track yet.";
          try {
            const payload = (await res.json()) as { error?: string };
            if (payload?.error) message = payload.error;
          } catch {
            // keep default error
          }
          useToasts.getState().push("Couldn't download theme song", "error", { detail: message });
          return;
        }
        const blob = await res.blob();
        if (blob.size < 8_000) {
          useToasts.getState().push("Couldn't download theme song", "error", {
            detail: "Audio stream returned incomplete data.",
          });
          return;
        }
        const filename = parseFilenameFromHeader(
          res.headers.get("content-disposition"),
          fallbackSongFilename(song)
        );
        try {
          await saveBlobAsync(blob, filename);
        } catch (saveErr) {
          const detail =
            saveErr instanceof Error && saveErr.message.trim()
              ? saveErr.message.trim()
              : "Could not save theme song to device.";
          useToasts.getState().push("Couldn't save theme song", "error", { detail });
          return;
        }
        const mb = (blob.size / (1024 * 1024)).toFixed(1);
        useToasts.getState().push("Theme song saved", "success", {
          detail: `${filename} · ${mb} MB`,
        });
      } catch {
        useToasts.getState().push("Couldn't download theme song", "error", {
          detail: "Check your connection and try again.",
        });
      } finally {
        setDownloadingId((cur) => (cur === song.id ? null : cur));
      }
    },
    [animeLabel, downloadingId]
  );

  const stepTrack = useCallback(
    (delta: -1 | 1) => {
      if (!tracks.length) return;
      const base = activeIndex >= 0 ? activeIndex : 0;
      const nextIdx = (base + delta + tracks.length) % tracks.length;
      playTrack(tracks[nextIdx]);
    },
    [activeIndex, playTrack, tracks]
  );

  const seekTo = useCallback(
    (sec: number) => {
      setCurrentTime(sec);
      if (
        audioSourceMode === "youtube" &&
        activeTrackRef.current?.youtubeId &&
        ytPlayerRef.current &&
        ytReadyRef.current
      ) {
        try {
          ytPlayerRef.current.seekTo(sec, true);
        } catch {
          // ignore seek before ready
        }
        return;
      }
      if (audioRef.current) {
        audioRef.current.currentTime = sec;
      }
    },
    [audioSourceMode]
  );

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      if (ytPlayerRef.current && ytReadyRef.current) {
        try {
          if (next) ytPlayerRef.current.mute();
          else ytPlayerRef.current.unMute();
        } catch {
          // ignore
        }
      }
      if (audioRef.current) audioRef.current.muted = next;
      return next;
    });
  }, []);

  if (!loading && tracks.length === 0) return null;

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const hasActiveYoutube = Boolean(activeTrack?.youtubeId) && audioSourceMode === "youtube";
  const activeDownloading = Boolean(activeTrack && downloadingId === activeTrack.id);

  return (
    <section
      ref={sectionRef}
      aria-label="Anime theme songs"
      className="w-full max-w-full min-w-0 scroll-mt-24 overflow-hidden"
    >
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2.5">
        <SectionHeader title="Theme Songs" jp="主題歌" />
        {tracks.length > 0 && (
          <div
            className="flex max-w-full flex-wrap items-center gap-1.5"
            role="tablist"
            aria-label="Filter theme songs"
          >
            {(
              [
                { id: "all", label: `All (${counts.all})` },
                ...(counts.opening > 0
                  ? [{ id: "opening" as const, label: `OP (${counts.opening})` }]
                  : []),
                ...(counts.ending > 0
                  ? [{ id: "ending" as const, label: `ED (${counts.ending})` }]
                  : []),
                ...(counts.ost > 0
                  ? [{ id: "ost" as const, label: `OST (${counts.ost})` }]
                  : []),
              ] as const
            ).map((tab) => {
              const active = filter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(tab.id)}
                  className={`press rounded-full px-3 py-1.5 text-[11px] font-semibold transition ${
                    active
                      ? "bg-white text-[#14192a]"
                      : "bg-white/[0.08] text-white/75 hover:bg-white/[0.15] hover:text-white"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Persistent Full-Length Soundtrack Player */}
      {activeTrack && (
        <div
          className="glass-strong mb-4 w-full max-w-full overflow-hidden rounded-[22px] p-3.5"
          data-testid="theme-song-player"
        >
          {/* YouTube player host: real >=240x135 frame even when collapsed so YouTube IFrame API allows playback */}
          {hasActiveYoutube && (
            <div
              className={
                showVideo
                  ? "mb-3 aspect-video w-full overflow-hidden rounded-[16px] bg-black ring-1 ring-white/15"
                  : "pointer-events-none h-0 w-full overflow-hidden opacity-0"
              }
              aria-hidden={!showVideo}
            >
              <div
                ref={ytContainerRef}
                className={showVideo ? "h-full w-full" : "h-[200px] w-[320px]"}
              />
            </div>
          )}

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <img
                src={activeTrack.artwork || poster || "/icon-192.png"}
                alt={activeTrack.title}
                referrerPolicy="no-referrer"
                className="h-12 w-12 shrink-0 rounded-xl object-cover ring-1 ring-white/20"
                decoding="async" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[10px] font-bold uppercase tracking-[0.16em] text-[var(--accent)]">
                    {KIND_LABEL[activeTrack.kind]}
                    {activeTrack.episodes ? ` · ${activeTrack.episodes}` : ""}
                    {buffering
                      ? " · Loading"
                      : audioSourceMode === "m4a"
                        ? " · Full Audio · M4A"
                        : " · Full Song"}
                  </span>
                  {playing && (
                    <span className="inline-flex shrink-0 items-end gap-0.5" aria-hidden="true">
                      <span className="h-2.5 w-0.5 animate-pulse rounded-full bg-[var(--accent)]" />
                      <span className="h-3.5 w-0.5 animate-pulse rounded-full bg-white [animation-delay:120ms]" />
                      <span className="h-2 w-0.5 animate-pulse rounded-full bg-[var(--accent)] [animation-delay:240ms]" />
                    </span>
                  )}
                </div>
                <p className="truncate text-sm font-bold text-white">{activeTrack.title}</p>
                <p className="truncate text-xs text-white/60">{activeTrack.artist}</p>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 sm:justify-end">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => stepTrack(-1)}
                  aria-label="Previous theme song"
                  className="press flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                >
                  <BsSkipStartFill size={16} />
                </button>
                <button
                  type="button"
                  onClick={() => playTrack(activeTrack)}
                  aria-label={playing ? "Pause theme song" : "Play theme song"}
                  className="press flex h-11 w-11 items-center justify-center rounded-full bg-white text-[#14192a] shadow-md hover:scale-105"
                >
                  {playing ? (
                    <BsFillPauseFill size={18} />
                  ) : (
                    <BsFillPlayFill size={18} className="ml-0.5" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => stepTrack(1)}
                  aria-label="Next theme song"
                  className="press flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                >
                  <BsSkipEndFill size={16} />
                </button>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? "Unmute theme song" : "Mute theme song"}
                  className="press flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white/85 hover:bg-white/20"
                >
                  {muted ? <BsVolumeMuteFill size={16} /> : <BsVolumeUpFill size={16} />}
                </button>
                <button
                  type="button"
                  disabled={activeDownloading}
                  onClick={() => void downloadTrack(activeTrack)}
                  aria-label={`Download ${activeTrack.title} as M4A`}
                  data-testid="theme-download-active"
                  className="press flex h-10 items-center gap-1.5 rounded-full bg-white/10 px-3 text-[11px] font-semibold text-white/90 transition hover:bg-white/20 disabled:opacity-60"
                >
                  {activeDownloading ? (
                    <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                  ) : (
                    <BsDownload size={12} />
                  )}
                  <span>{activeDownloading ? "Saving…" : "M4A"}</span>
                </button>
                {hasActiveYoutube && (
                  <button
                    type="button"
                    onClick={() => setShowVideo((v) => !v)}
                    aria-label={showVideo ? "Switch to audio mode" : "Show music video"}
                    aria-pressed={showVideo}
                    className={`press flex h-10 items-center gap-1.5 rounded-full px-3 text-[11px] font-semibold transition ${
                      showVideo
                        ? "bg-white text-[#14192a]"
                        : "bg-white/10 text-white/85 hover:bg-white/20"
                    }`}
                  >
                    <BsCameraVideoFill size={12} />
                    <span>{showVideo ? "Audio" : "Video"}</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="mt-3 flex items-center gap-2.5">
            <span className="w-9 shrink-0 text-right font-mono text-[11px] tabular-nums text-white/65">
              {formatClock(currentTime)}
            </span>
            <div className="relative flex flex-1 items-center">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                <div
                  className="h-full w-full origin-left rounded-full bg-gradient-to-r from-[var(--accent)] to-white transition-transform duration-150 will-change-transform"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(1, progressPct / 100))})` }}
                />
              </div>
              <input
                type="range"
                min={0}
                max={duration > 0 ? duration : 210}
                step={0.5}
                value={currentTime}
                aria-label="Seek theme song"
                onChange={(e) => seekTo(Number(e.target.value))}
                className="absolute inset-0 h-6 w-full cursor-pointer opacity-0"
              />
            </div>
            <span className="w-9 shrink-0 font-mono text-[11px] tabular-nums text-white/55">
              {duration > 0 ? formatClock(duration) : "--:--"}
            </span>
          </div>

          {audioError && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-200/90">
              <p className="min-w-0 flex-1">{audioError}</p>
              {activeTrack.youtubeId && (
                <a
                  href={`https://www.youtube.com/watch?v=${encodeURIComponent(activeTrack.youtubeId)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="shrink-0 rounded-full bg-white/12 px-2.5 py-1 font-semibold text-white hover:bg-white/20"
                >
                  Open on YouTube
                </a>
              )}
            </div>
          )}
        </div>
      )}

      {loading ? (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div
              key={i}
              className="flex h-[68px] w-full min-w-0 animate-pulse items-center gap-3 overflow-hidden rounded-[20px] bg-white/[0.06] p-3 ring-1 ring-white/10"
            >
              <div className="h-11 w-11 shrink-0 rounded-xl bg-white/10" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="h-3.5 w-2/3 rounded bg-white/12" />
                <div className="h-2.5 w-1/3 rounded bg-white/8" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {visibleTracks.map((song) => {
            const isCurrent = activeId === song.id;
            const isSongPlaying = isCurrent && playing;
            const isDownloading = downloadingId === song.id;
            return (
              <div
                key={song.id}
                className={`group flex min-h-[68px] w-full max-w-full min-w-0 items-center gap-2 overflow-hidden rounded-[20px] p-2 pr-2.5 transition ring-1 ${
                  isCurrent
                    ? "bg-white/[0.16] ring-[var(--accent)]/60"
                    : "material-panel ring-white/12 hover:bg-white/[0.14]"
                }`}
              >
                <button
                  type="button"
                  onClick={() => playTrack(song)}
                  aria-label={`${isSongPlaying ? "Pause" : "Play"} ${song.title} by ${song.artist}`}
                  className="press flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-xl bg-white/10 ring-1 ring-white/15">
                    {song.artwork || poster ? (
                      <img
                        src={song.artwork || poster}
                        alt=""
                        loading="lazy"
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                        decoding="async" />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-white/45">
                        <BsMusicNoteBeamed size={16} />
                      </div>
                    )}
                    <span
                      className={`absolute inset-0 flex items-center justify-center transition ${
                        isCurrent
                          ? "bg-black/55 text-white"
                          : "bg-black/35 text-white opacity-90 group-hover:bg-black/55"
                      }`}
                    >
                      {isSongPlaying ? (
                        <BsFillPauseFill size={18} />
                      ) : (
                        <BsFillPlayFill size={18} className="ml-0.5" />
                      )}
                    </span>
                  </div>

                  <span className="min-w-0 flex-1 overflow-hidden">
                    <span className="block truncate text-[13.5px] font-bold text-white">
                      {song.title}
                    </span>
                    <span className="mt-0.5 block truncate text-[11.5px] text-white/60">
                      {song.artist}
                      <span className="mx-1.5 text-white/30">·</span>
                      <span className="font-semibold text-white/75">{KIND_LABEL[song.kind]}</span>
                      {song.episodes && (
                        <>
                          <span className="mx-1.5 text-white/30">·</span>
                          <span className="text-white/50">{song.episodes}</span>
                        </>
                      )}
                    </span>
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-1.5">
                  {song.durationSec && song.durationSec > 0 && (
                    <span className="hidden font-mono text-[11px] tabular-nums text-white/55 sm:inline">
                      {formatClock(song.durationSec)}
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={isDownloading}
                    onClick={() => void downloadTrack(song)}
                    aria-label={`Download ${song.title} (.m4a)`}
                    title={`Download ${song.title} (.m4a)`}
                    data-testid="theme-download-btn"
                    className="press flex h-10 w-10 items-center justify-center rounded-full bg-white/[0.08] text-white/75 transition hover:bg-white/20 hover:text-white disabled:opacity-60"
                  >
                    {isDownloading ? (
                      <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                    ) : (
                      <BsDownload size={14} />
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

export default ThemeSongsSection;
