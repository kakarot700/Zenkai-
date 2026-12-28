import { useCallback, useEffect, useMemo, useState } from "react";
import { createAbortController } from "@/lib/browserCompat";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { AiOutlineLeft } from "react-icons/ai";
import { BsDownload, BsFillPlayFill, BsLightningChargeFill } from "react-icons/bs";
import OtakuPlayer, { type OtakuPlayerError, type SkipMarker } from "@/components/OtakuPlayer";
import Footer from "@/components/Footer";
import { BlackPill, Card, IconBadge, InfoRow, SuccessChip } from "@/components/ui";
import { getMovie, movies } from "@/lib/movies";

import { getAutoNext, saveAutoNext } from "@/server/stream";
import { deviceStorage } from "@/lib/deviceStorage";
import useToasts from "@/lib/toast";
import { canSaveDirectly, downloadName, saveUrl } from "@/lib/download";

const SHORTCUTS: { key: string; action: string }[] = [
  { key: "Space / K", action: "Play · pause" },
  { key: "J / L", action: "Back · forward 10s" },
  { key: "← / →", action: "Seek 5s" },
  { key: "↑ / ↓", action: "Volume" },
  { key: "M", action: "Mute" },
  { key: "C", action: "Cycle subtitles" },
  { key: "F", action: "Fullscreen" },
];

const formatMMSS = (t: number) => {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
};

const Watch = () => {
  const navigate = useNavigate();
  const autoStart = useLocation().state?.autoStart === true;
  const { movieId } = useParams();
  const data = getMovie(movieId);
  const [autoNext, setAutoNext] = useState(getAutoNext);
  const [markers, setMarkers] = useState<SkipMarker[]>([]);
  const [resumeAt, setResumeAt] = useState<number | null>(null);
  const [startOffset, setStartOffset] = useState(0);
  const [saving, setSaving] = useState<number | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const push = useToasts((s) => s.push);

  const malId = data?.malId;
  const progressKey = data ? `otaku-pos-${data.id}` : null;

  useEffect(() => {
    setMarkers([]);
    if (!malId) return;
    let alive = true;
    const controller = createAbortController();
    void import("@/lib/aniskip")
      .then(({ fetchAniSkipMarkers }) =>
        fetchAniSkipMarkers({
          malId,
          ep: 1,
          duration: 25,
          signal: controller.signal,
        })
      )
      .then((results) => {
        if (!alive || !results.length) return;
        setMarkers(
          results.map((r) => ({
            start: r.start,
            end: r.end,
            label: r.label,
          }))
        );
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (controller) controller.abort();
    };
  }, [malId]);

  useEffect(() => {
    setResumeAt(null);
    setStartOffset(0);
    setPlaybackError(null);
    setRetryNonce(0);
    if (!progressKey || autoStart) return;
    try {
      const saved = Number(deviceStorage.getItem(progressKey));
      if (Number.isFinite(saved) && saved > 8) setResumeAt(saved);
    } catch {
      /* ignore */
    }
  }, [progressKey, autoStart]);

  const onPlayerError = useCallback((err: OtakuPlayerError) => {
    if (err.stalled) {
      push("Stream is stalling — attempting to recover", "info");
    }
  }, [push]);

  const onPlayerFatal = useCallback((err: OtakuPlayerError) => {
    setPlaybackError(err.message);
  }, []);

  const retryPlayback = useCallback(() => {
    setPlaybackError(null);
    setRetryNonce((v) => v + 1);
  }, []);

  const onProgress = useCallback(
    (t: number) => {
      if (!progressKey) return;
      try {
        if (Math.floor(t) !== Math.floor(Number(deviceStorage.getItem(progressKey) ?? 0))) {
          deviceStorage.setItem(progressKey, String(t));
        }
      } catch {
        /* ignore */
      }
    },
    [progressKey]
  );

  /* These clips are served as ordinary files by a host that allows a
     cross-origin read, so this is a real save — no player page, no hand-off. */
  const saveClip = useCallback(async () => {
    if (!data || saving !== null) return;
    setSaving(0);
    try {
      await saveUrl(
        data.videoUrl,
        downloadName(data.title, { url: data.videoUrl }),
        (percent) => setSaving(percent ?? 0)
      );
      push("Clip saved to your device", "success", { detail: data.title });
    } catch (error) {
      push("Couldn't save this clip", "error", {
        detail: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setSaving(null);
    }
  }, [data, saving, push]);

  const queue = useMemo(() => {
    if (!data) return [];
    const idx = movies.findIndex((m) => m.id === data.id);
    return [...movies.slice(idx + 1), ...movies.slice(0, idx)];
  }, [data]);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [movieId]);

  if (!data) {
    return (
      <>
        <div className="flex min-h-screen items-center justify-center px-4">
          <div className="card-light rounded-[24px] p-10 text-center">
            <p className="text-[17px] font-semibold text-[var(--ink)]">Clip not found</p>
            <p className="mt-1.5 text-[13px] text-[var(--ink-soft)]">
              That classic clip isn't in the collection.
            </p>
            <div className="mt-5 flex justify-center">
              <BlackPill onClick={() => navigate("/")}>Back home</BlackPill>
            </div>
          </div>
        </div>
      </>
    );
  }

  const next = queue[0];

  return (
    <div className="watch-page min-h-screen pb-24">
      {/* top bar */}
      <nav className="glass liquid-watch-nav sticky z-30 flex items-center gap-3 px-3 py-3 md:px-5">
        <button
          onClick={() => navigate("/")}
          aria-label="Back to home"
          className="press flex h-10 w-10 shrink-0 items-center justify-center rounded-full glass text-white/85 transition hover:bg-white/20 hover:text-white"
        >
          <AiOutlineLeft size={18} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold tracking-[-0.015em] text-white">
            {data.title}
          </p>
          <p className="truncate text-[11.5px] text-white/55">
            Classic clip · {data.duration} episodes · {data.year}
          </p>
        </div>
        {canSaveDirectly(data.videoUrl) && (
          <button
            type="button"
            onClick={() => void saveClip()}
            disabled={saving !== null}
            aria-label="Download this clip as a file"
            className="press flex items-center gap-1.5 rounded-full bg-white/10 px-3.5 py-2 text-[12.5px] font-semibold text-white/80 ring-1 ring-white/15 transition hover:bg-white/20 hover:text-white disabled:opacity-60"
          >
            <BsDownload size={12} />
            {saving === null ? "Download" : `${saving}%`}
          </button>
        )}
        <button
          onClick={() => { setAutoNext(!autoNext); saveAutoNext(!autoNext); }}
          className={`press flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[12.5px] font-semibold transition ${
            autoNext
              ? "bg-[var(--success)]/20 text-white ring-1 ring-[var(--success)]/40"
              : "bg-white/10 text-white/70 ring-1 ring-white/15 hover:bg-white/20 hover:text-white"
          }`}
        >
          <BsLightningChargeFill size={11} />
          Autoplay {autoNext ? "on" : "off"}
        </button>
      </nav>

      <main className="mx-auto mt-4 grid max-w-[1400px] gap-5 px-4 md:px-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-5">
          <div className="otaku-player-wrap relative overflow-hidden rounded-[28px] bg-black ring-1 ring-white/12">
            <OtakuPlayer
              key={`${data.id}-${startOffset}-${retryNonce}`}
              src={data.videoUrl}
              poster={data.thumbnailUrl}
              title={data.title}
              subtitleTracks={data.subtitles}
              autoPlay={autoStart || startOffset > 0 || retryNonce > 0}
              initialTime={startOffset}
              onProgress={onProgress}
              onError={onPlayerError}
              onFatal={onPlayerFatal}
              skipMarkers={markers}
              onEnded={() => {
                if (progressKey) deviceStorage.removeItem(progressKey);
                if (autoNext && next) navigate(`/play/${next.id}`, { state: { autoStart: true } });
              }}
            />

            {playbackError && (
              <div
                role="alert"
                className="absolute inset-0 z-30 flex items-center justify-center bg-black/82 p-4 text-center"
              >
                <div className="card-light rise w-full max-w-[340px] rounded-[24px] p-6 text-center">
                  <p className="text-[15px] font-semibold text-[var(--ink)]">
                    Playback interrupted
                  </p>
                  <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--ink-soft)]">
                    {playbackError}
                  </p>
                  <div className="mt-5 flex flex-wrap justify-center gap-2">
                    <BlackPill onClick={retryPlayback}>Retry playback</BlackPill>
                    {next && (
                      <button
                        type="button"
                        onClick={() => navigate(`/play/${next.id}`, { state: { autoStart: true } })}
                        className="press rounded-full bg-white/[0.06] px-4 py-2 text-[13px] font-semibold text-[var(--ink)] transition hover:bg-white/10"
                      >
                        Play next
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {resumeAt !== null && startOffset === 0 && (
              <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/70">
                <div className="card-light rise w-[300px] rounded-[24px] p-6 text-center">
                  <p className="text-[12.5px] font-medium text-[var(--ink-soft)]">You left off at</p>
                  <p className="tnum mt-1 text-[34px] font-semibold tracking-[-0.03em] text-[var(--ink)]">
                    {formatMMSS(resumeAt)}
                  </p>
                  <div className="mt-5 flex justify-center gap-2">
                    <BlackPill onClick={() => setStartOffset(resumeAt)}>
                      <BsFillPlayFill size={13} />
                      Resume
                    </BlackPill>
                    <button
                      onClick={() => {
                        setResumeAt(null);
                        setStartOffset(0.01);
                      }}
                      className="press rounded-full bg-white/[0.06] px-4 py-2 text-[13px] font-semibold text-[var(--ink)] transition hover:bg-white/10"
                    >
                      Start over
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div data-pip-hide="true" className="space-y-5">
            <Card
              title={data.title}
              meta={`${data.year} · ${data.rating} · ${data.duration} episodes`}
              badge={
                <IconBadge tone="warm">
                  <BsFillPlayFill size={13} />
                </IconBadge>
              }
            >
              <p className="text-[13.5px] leading-relaxed text-[var(--ink-soft)]">{data.description}</p>
              <div className="mt-3.5 flex flex-wrap gap-1.5">
                {data.genre.split(" · ").map((g) => (
                  <span key={g} className="chip-dark">
                    {g}
                  </span>
                ))}
              </div>
              <div className="mt-3.5 flex flex-wrap items-center gap-2 border-t border-white/[0.07] pt-3.5">
                <SuccessChip>CC in English & 日本語 · press C</SuccessChip>
                {markers.length > 0 && <SuccessChip>OP/ED markers loaded</SuccessChip>}
              </div>
            </Card>

            <Card
              title="Keyboard shortcuts"
              meta="Works whenever the player is focused"
              badge={
                <IconBadge tone="ink">
                  <span className="text-[13px] font-bold">⌘</span>
                </IconBadge>
              }
            >
              <div className="grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-3 lg:grid-cols-4">
                {SHORTCUTS.map((s) => (
                  <div key={s.key} className="flex items-center justify-between gap-2 py-1">
                    <span className="truncate text-[12.5px] text-[var(--ink-soft)]">{s.action}</span>
                    <kbd className="shrink-0 rounded-md bg-white/[0.07] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--ink)]">
                      {s.key}
                    </kbd>
                  </div>
                ))}
              </div>
            </Card>
          </div>
        </div>

        <aside data-pip-hide="true" className="space-y-5">
          <Card
            title="Up next"
            meta={autoNext ? "Autoplay is on" : "Autoplay is off"}
            badge={
              <IconBadge tone="accent">
                <BsFillPlayFill size={13} />
              </IconBadge>
            }
            flush
          >
            <div className="px-2 pb-2">
              {queue.map((m) => (
                <button
                  key={m.id}
                  onClick={() => navigate(`/play/${m.id}`)}
                  className="flex w-full items-center gap-3 rounded-[18px] px-3 py-2.5 text-left transition hover:bg-white/[0.04]"
                >
                  <span className="relative aspect-video w-[86px] shrink-0 overflow-hidden rounded-[12px]">
                    <img src={m.thumbnailUrl} alt="" className="h-full w-full object-cover" decoding="async" />
                    <span className="absolute inset-0 flex items-center justify-center bg-black/35 opacity-0 transition hover:opacity-100">
                      <BsFillPlayFill size={16} className="text-white" />
                    </span>
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-semibold text-[var(--ink)]">
                      {m.title}
                    </span>
                    <span className="block truncate text-[11.5px] text-[var(--ink-soft)]">
                      {m.genre}
                    </span>
                    <span className="block text-[11px] text-[var(--ink-faint)]">
                      {m.duration} eps · {m.year}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </Card>

          <Card title="Playback" meta="This clip">
            <InfoRow label="Subtitles" value="English · 日本語" />
            <InfoRow label="Skip markers" value={markers.length ? `${markers.length} loaded` : "none"} />
            <InfoRow label="Autoplay next" value={autoNext ? "On" : "Off"} />
          </Card>
        </aside>
      </main>

      {/* The dock is hidden on /play, so the full bottom reserve would be dead
          space under a page that never floats anything there. */}
      <Footer compact />
    </div>
  );
};

export default Watch;
