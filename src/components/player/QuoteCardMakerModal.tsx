// ─────────────────────────────────────────────────────────────
//  1-Tap Subtitle Quote Card & Reaction Loop Maker Modal
//  Strictly lazy-loaded on demand from PlayerMenus.
// ─────────────────────────────────────────────────────────────

import { memo, useEffect, useRef, useState } from "react";
import { BsCameraFill, BsClipboardCheck, BsDownload, BsFilm, BsX } from "react-icons/bs";
import { useOverlayFocusTrap } from "@/components/player/useOverlayFocusTrap";
import { saveBlobAsync } from "@/lib/download";
import {
  captureReactionLoop,
  detectSupportedReactionLoopMime,
  drawQuoteCardOnCanvas,
  renderQuoteCardPng,
} from "@/lib/quoteCardMaker";

export interface QuoteCardMakerModalProps {
  open: boolean;
  onClose: () => void;
  video: HTMLVideoElement | null;
  anime4kCanvas?: HTMLCanvasElement | null;
  captureAnime4KFrame?: (() => HTMLCanvasElement | null) | null;
  assCanvas?: HTMLCanvasElement | null;
  animeTitle: string;
  episodeLabel: string;
  initialQuote: string;
  timestampSec: number;
}

const QuoteCardMakerModal = memo(function QuoteCardMakerModal({
  open,
  onClose,
  video,
  anime4kCanvas,
  captureAnime4KFrame,
  assCanvas,
  animeTitle,
  episodeLabel,
  initialQuote,
  timestampSec,
}: QuoteCardMakerModalProps) {
  const dialogPanelRef = useRef<HTMLDivElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [quoteText, setQuoteText] = useState(initialQuote);
  const [loopDuration, setLoopDuration] = useState<3 | 4 | 6>(4);
  const [taintedFallback, setTaintedFallback] = useState(false);
  const [recordingPct, setRecordingPct] = useState<number | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  useOverlayFocusTrap({ open, containerRef: dialogPanelRef });

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  useEffect(() => {
    if (open) {
      setQuoteText(initialQuote);
      setStatusMessage(null);
      setRecordingPct(null);
    }
  }, [open, initialQuote]);

  useEffect(() => {
    if (!open || !previewCanvasRef.current) return;
    const resolvedCanvas = captureAnime4KFrame?.() ?? anime4kCanvas;
    const res = drawQuoteCardOnCanvas(previewCanvasRef.current, {
      video,
      anime4kCanvas: resolvedCanvas,
      assCanvas,
      animeTitle,
      episodeLabel,
      quoteText,
      timestampSec,
      width: 960,
      height: 540,
    });
    setTaintedFallback(res.taintedFallback);
  }, [open, video, anime4kCanvas, captureAnime4KFrame, assCanvas, animeTitle, episodeLabel, quoteText, timestampSec]);

  if (!open) return null;

  const loopSupported = Boolean(detectSupportedReactionLoopMime());

  const handleSavePng = async () => {
    setStatusMessage("Rendering PNG Quote Card…");
    const resolvedCanvas = captureAnime4KFrame?.() ?? anime4kCanvas;
    const result = await renderQuoteCardPng({
      video,
      anime4kCanvas: resolvedCanvas,
      assCanvas,
      animeTitle,
      episodeLabel,
      quoteText,
      timestampSec,
    });
    if (!result.blob) {
      setStatusMessage("Could not render quote card.");
      return;
    }
    try {
      await saveBlobAsync(result.blob, result.filename);
      setStatusMessage(
        result.taintedFallback
          ? "Saved Liquid Glass Quote Card (stream blocked raw frame capture)."
          : "Quote Card PNG saved!"
      );
    } catch {
      setStatusMessage("Could not save PNG file.");
    }
  };

  const handleCopyPng = async () => {
    const resolvedCanvas = captureAnime4KFrame?.() ?? anime4kCanvas;
    const result = await renderQuoteCardPng({
      video,
      anime4kCanvas: resolvedCanvas,
      assCanvas,
      animeTitle,
      episodeLabel,
      quoteText,
      timestampSec,
    });
    if (!result.blob) {
      setStatusMessage("Could not render quote card.");
      return;
    }
    if (
      typeof ClipboardItem !== "undefined" &&
      typeof navigator !== "undefined" &&
      typeof navigator.clipboard?.write === "function"
    ) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": result.blob })]);
        setStatusMessage("Quote Card copied to clipboard!");
        return;
      } catch {
        /* fall through to file save */
      }
    }
    await saveBlobAsync(result.blob, result.filename).catch(() => undefined);
    setStatusMessage("Clipboard unavailable — saved PNG instead.");
  };

  const handleRecordLoop = async () => {
    setRecordingPct(1);
    setStatusMessage(`Recording ${loopDuration}s reaction loop…`);
    const result = await captureReactionLoop(
      {
        video,
        anime4kCanvas,
        assCanvas,
        animeTitle,
        episodeLabel,
        quoteText,
        timestampSec,
      },
      {
        durationSec: loopDuration,
        onProgress: (pct) => setRecordingPct(pct),
      }
    );
    setRecordingPct(null);
    if (!result.ok || !result.blob) {
      setStatusMessage(result.fallbackReason || "Reaction loop capture unavailable.");
      return;
    }
    try {
      await saveBlobAsync(result.blob, result.filename);
      setStatusMessage(`Saved ${loopDuration}s reaction loop (${result.filename})!`);
    } catch {
      setStatusMessage("Could not save reaction loop clip.");
    }
  };

  return (
    <div
      data-player-overlay="true"
      data-testid="quote-card-maker-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Subtitle Quote Card & Reaction Loop Maker"
      onClick={onClose}
      className="liquid-dialog-backdrop fixed top-0 right-0 bottom-0 left-0 z-[95] flex items-center justify-center p-4"
    >
      <div
        ref={dialogPanelRef}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="glass-strong liquid-popover w-full max-w-[540px] rounded-[24px] p-4 shadow-2xl outline-none"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BsCameraFill size={15} className="text-[var(--accent)]" />
            <h3 className="text-[14px] font-bold text-white">Quote Card &amp; Reaction Loop Maker</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Quote Card Maker"
            className="flex h-9 w-9 items-center justify-center rounded-full text-white/65 hover:bg-white/12 hover:text-white"
          >
            <BsX size={20} />
          </button>
        </div>

        <div className="overflow-hidden rounded-2xl border border-white/15 bg-black/50">
          <canvas
            ref={previewCanvasRef}
            data-testid="quote-card-preview-canvas"
            className="block h-auto w-full"
          />
        </div>

        {taintedFallback && (
          <p className="mt-2 rounded-xl bg-amber-500/12 px-2.5 py-1.5 text-[11px] text-amber-200">
            Stream CDN blocks cross-origin frame pixels — using stylized Liquid Glass backdrop automatically.
          </p>
        )}

        <div className="mt-3">
          <label className="mb-1 block text-[11px] font-semibold uppercase tracking-[0.1em] text-white/60">
            Subtitle Quote
          </label>
          <textarea
            data-testid="quote-card-text-input"
            rows={2}
            value={quoteText}
            onChange={(e) => setQuoteText(e.target.value)}
            placeholder="Type or edit the active subtitle line…"
            className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-[12.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
          />
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="quote-card-save-png"
            onClick={() => void handleSavePng()}
            className="press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)]/25 px-3 text-[12px] font-semibold text-[var(--accent)] ring-1 ring-[var(--accent)]/45 hover:bg-[var(--accent)]/35"
          >
            <BsDownload size={13} />
            Save PNG Card
          </button>
          <button
            type="button"
            data-testid="quote-card-copy-png"
            onClick={() => void handleCopyPng()}
            className="press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-white/10 px-3 text-[12px] font-semibold text-white hover:bg-white/18"
          >
            <BsClipboardCheck size={13} />
            Copy PNG
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/[0.06] p-2.5">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-semibold text-white/70">Loop:</span>
            {([3, 4, 6] as const).map((sec) => (
              <button
                key={sec}
                type="button"
                aria-pressed={loopDuration === sec}
                onClick={() => setLoopDuration(sec)}
                className={`rounded-lg px-2 py-1 text-[11px] font-semibold transition ${
                  loopDuration === sec
                    ? "bg-[var(--accent)]/25 text-[var(--accent)]"
                    : "bg-white/10 text-white/75 hover:bg-white/18"
                }`}
              >
                {sec}s
              </button>
            ))}
          </div>
          <button
            type="button"
            data-testid="quote-card-record-loop"
            disabled={recordingPct !== null || !loopSupported}
            onClick={() => void handleRecordLoop()}
            className="press inline-flex min-h-[34px] items-center gap-1.5 rounded-xl bg-white/12 px-3 text-[11.5px] font-semibold text-white hover:bg-white/20 disabled:opacity-45"
          >
            <BsFilm size={12} />
            {recordingPct !== null
              ? `Recording ${recordingPct}%…`
              : loopSupported
                ? `Record ${loopDuration}s Loop`
                : "Loop Unsupported"}
          </button>
        </div>

        {statusMessage && (
          <p data-testid="quote-card-status" className="mt-2.5 text-center text-[11.5px] font-semibold text-[var(--success)]">
            {statusMessage}
          </p>
        )}
      </div>
    </div>
  );
});

export default QuoteCardMakerModal;
