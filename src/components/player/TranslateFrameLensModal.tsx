// ─────────────────────────────────────────────────────────────
//  Lazy-Loaded Wave 3 "Translate Frame" AI Sign Lens Modal
//
//  Captures the paused video frame, checks local + edge cache
//  via `/api/translate-frame`, and displays translated sign
//  overlays cleanly without bloating the player bundle.
// ─────────────────────────────────────────────────────────────

import { memo, useCallback, useEffect, useState } from "react";
import { BsArrowClockwise, BsTranslate } from "react-icons/bs";
import Sheet from "@/components/Sheet";
import {
  captureVideoFrameForLens,
  getSignLensStatusSummary,
  translateVideoFrame,
  type CapturedVideoFrame,
  type TranslateFrameResult,
} from "@/lib/translateFrameLens";

export interface TranslateFrameLensModalProps {
  open: boolean;
  onClose: () => void;
  video: HTMLVideoElement | null;
  episodeKey?: string;
  timestampSec: number;
}

const TranslateFrameLensModal = memo(function TranslateFrameLensModal({
  open,
  onClose,
  video,
  episodeKey,
  timestampSec,
}: TranslateFrameLensModalProps) {
  const [busy, setBusy] = useState(false);
  const [frame, setFrame] = useState<CapturedVideoFrame | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [result, setResult] = useState<TranslateFrameResult | null>(null);

  const runScan = useCallback(async () => {
    setBusy(true);
    setCaptureError(null);
    setResult(null);
    const captured = captureVideoFrameForLens(video);
    if (!captured.frame) {
      setFrame(null);
      setCaptureError(captured.error ?? "Unable to capture video frame.");
      setBusy(false);
      return;
    }
    setFrame(captured.frame);
    const translated = await translateVideoFrame({
      dataUrl: captured.frame.dataUrl,
      cacheKey: captured.frame.cacheKey,
      dHash64: captured.frame.dHash64,
      episodeKey,
      timestampSec,
      targetLang: "en",
    });
    setResult(translated);
    setBusy(false);
  }, [video, episodeKey, timestampSec]);

  useEffect(() => {
    if (!open) return;
    void runScan();
  }, [open, runScan]);

  return (
    <Sheet open={open} onClose={onClose} title="AI Sign Lens · Translate Frame">
      <div className="space-y-3.5 text-sm text-white" data-testid="translate-frame-lens-modal">
        <div className="flex items-center justify-between gap-2 text-xs text-white/75">
          <span className="inline-flex items-center gap-1.5">
            <BsTranslate className="h-3.5 w-3.5 text-sky-300" />
            Edge-cached on-screen Japanese sign translator
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void runScan()}
            className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/10 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/20 disabled:opacity-50"
          >
            <BsArrowClockwise className={busy ? "animate-spin" : ""} />
            Re-scan
          </button>
        </div>

        {captureError && (
          <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-3 text-xs text-amber-200">
            {captureError}
          </div>
        )}

        {frame && (
          <div className="relative overflow-hidden rounded-xl border border-white/15 bg-black">
            <img
              src={frame.dataUrl}
              alt="Captured video frame for AI Sign Lens"
              className="block max-h-56 w-full object-contain"
              decoding="async" />
            {result?.overlays.map((ov) => (
              <div
                key={ov.id}
                style={{
                  left: `${Math.max(0, Math.min(90, ov.box.x * 100))}%`,
                  top: `${Math.max(0, Math.min(85, ov.box.y * 100))}%`,
                }}
                className="absolute rounded-md border border-sky-400/50 bg-black/85 px-2 py-1 text-[11px] text-white shadow-lg"
              >
                <div className="font-semibold text-sky-200">{ov.translatedText}</div>
                <div className="text-[10px] text-white/65">{ov.originalText}</div>
              </div>
            ))}
          </div>
        )}

        {busy && (
          <p className="text-xs text-white/65">Scanning frame & checking edge cache…</p>
        )}

        {!busy && result && (() => {
          const summary = getSignLensStatusSummary(result);
          return (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-[11px] text-white/60">
                <span>Source: {summary.sourceLabel}</span>
                <span>{summary.headline}</span>
              </div>
              {summary.degraded && (
                <div
                  data-testid="translate-frame-degraded-notice"
                  role="status"
                  className="rounded-xl border border-amber-400/35 bg-amber-500/12 p-3 text-xs text-amber-100"
                >
                  <p className="font-semibold text-amber-200">{summary.headline}</p>
                  {summary.detail && (
                    <p className="mt-1 leading-relaxed text-amber-100/85">{summary.detail}</p>
                  )}
                </div>
              )}
              {!summary.degraded && summary.detail && (
                <p className="rounded-xl border border-white/10 bg-white/5 p-3 text-xs text-white/75">
                  {summary.detail}
                </p>
              )}
              {result.overlays.length > 0 && (
                <ul className="space-y-1.5">
                  {result.overlays.map((ov) => (
                    <li
                      key={ov.id}
                      className="rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs"
                    >
                      <div className="font-semibold text-white">{ov.translatedText}</div>
                      <div className="mt-0.5 text-white/60">
                        {ov.originalText}
                        {ov.reading ? ` (${ov.reading})` : ""}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })()}
      </div>
    </Sheet>
  );
});

export default TranslateFrameLensModal;
