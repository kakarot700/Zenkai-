import React, { useEffect, useMemo, useRef, useState } from "react";
import { BsDownload, BsGrid3X3GapFill, BsShareFill, BsStars } from "react-icons/bs";
import Sheet from "@/components/Sheet";
import { BlackPill, GhostPill, IconBadge, LightSegmented } from "@/components/ui";
import {
  buildWrappedStats,
  renderThreeByThreeCanvas,
  renderWrappedCanvas,
  shareOrDownloadCanvas,
  type ShareCardShow,
} from "@/lib/shareCardCanvas";
import useToasts from "@/lib/toast";
import useUserList from "@/lib/userlist";

export type ShareCardMode = "wrapped" | "grid3x3";

interface ShareCardModalProps {
  open: boolean;
  initialMode?: ShareCardMode;
  shows: Map<string, ShareCardShow>;
  onClose: () => void;
}

const ShareCardModal: React.FC<ShareCardModalProps> = ({
  open,
  initialMode = "wrapped",
  shows,
  onClose,
}) => {
  const push = useToasts((s) => s.push);
  const entries = useUserList((s) => s.entries);
  const watched = useUserList((s) => s.watched);

  const [mode, setMode] = useState<ShareCardMode>(initialMode);
  const [rendering, setRendering] = useState(false);
  const [busyExport, setBusyExport] = useState(false);
  const [editingSlot, setEditingSlot] = useState<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (open) {
      setMode(initialMode);
      setEditingSlot(null);
    }
  }, [open, initialMode]);

  const wrappedStats = useMemo(
    () => buildWrappedStats({ entries, watched, shows }),
    [entries, watched, shows]
  );

  const allLibraryShows = useMemo(() => {
    const out: ShareCardShow[] = [];
    shows.forEach((s) => out.push(s));
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }, [shows]);

  const [gridSlots, setGridSlots] = useState<Array<ShareCardShow | null>>([]);

  // Auto-populate 3x3 grid from top shows whenever modal opens
  useEffect(() => {
    if (!open) return;
    const auto = Array.from({ length: 9 }, (_, i) => wrappedStats.topShows[i] ?? null);
    setGridSlots(auto);
  }, [open, wrappedStats.topShows]);

  // Render preview canvas whenever mode or data updates
  useEffect(() => {
    if (!open) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let alive = true;
    setRendering(true);

    const run = async () => {
      if (mode === "wrapped") {
        await renderWrappedCanvas(canvas, wrappedStats);
      } else {
        await renderThreeByThreeCanvas(canvas, gridSlots);
      }
      if (alive) setRendering(false);
    };

    void run();
    return () => {
      alive = false;
    };
  }, [open, mode, wrappedStats, gridSlots]);

  const canWebShare =
    typeof navigator !== "undefined" && typeof navigator.share === "function";

  const handleExport = async (preferShare: boolean) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setBusyExport(true);
    try {
      const filename =
        mode === "wrapped" ? "zankai-wrapped-dna.png" : "zankai-3x3-favorites.png";
      const title =
        mode === "wrapped" ? "My Zankai Wrapped Taste DNA" : "My 3×3 Favorite Anime Grid";
      const result = await shareOrDownloadCanvas(canvas, filename, title, preferShare);
      if (result === "shared") {
        push("Ready to share", "success", { detail: "Opened your device share sheet." });
      } else if (result === "downloaded") {
        push("PNG downloaded", "success", { detail: `Saved ${filename} to your device.` });
      } else {
        push("Export failed", "error", { detail: "Could not generate PNG image." });
      }
    } finally {
      setBusyExport(false);
    }
  };

  const assignSlot = (slotIdx: number, show: ShareCardShow) => {
    setGridSlots((prev) => {
      const next = Array.from({ length: 9 }, (_, i) => prev[i] ?? null);
      next[slotIdx] = show;
      return next;
    });
    setEditingSlot(null);
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      eyebrow="Shareable Cards"
      title={mode === "wrapped" ? "Zankai Wrapped" : "3×3 Favorite Grid"}
      icon={
        <IconBadge tone="accent">
          {mode === "wrapped" ? <BsStars size={13} /> : <BsGrid3X3GapFill size={12} />}
        </IconBadge>
      }
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <GhostPill onClick={() => void handleExport(false)} disabled={busyExport || rendering}>
            <BsDownload size={12} />
            Download PNG
          </GhostPill>
          {canWebShare && (
            <BlackPill onClick={() => void handleExport(true)} disabled={busyExport || rendering}>
              <BsShareFill size={11} />
              Share Card
            </BlackPill>
          )}
        </div>
      }
    >
      <div className="space-y-4" data-testid="share-card-modal">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <LightSegmented
            segments={[
              { id: "wrapped" as const, label: "Zankai Wrapped" },
              { id: "grid3x3" as const, label: "3×3 Grid" },
            ]}
            value={mode}
            onChange={(next) => {
              setMode(next);
              setEditingSlot(null);
            }}
          />
          <span className="text-[11.5px] text-[var(--ink-soft)]">
            {rendering ? "Rendering…" : mode === "wrapped" ? "1080×1350 PNG" : "1080×1080 PNG"}
          </span>
        </div>

        {/* Live Canvas Preview */}
        <div className="relative overflow-hidden rounded-[20px] border border-white/15 bg-black/40 p-2">
          <canvas
            ref={canvasRef}
            data-testid="share-card-canvas"
            className="mx-auto block max-h-[420px] w-auto max-w-full rounded-[14px]"
          />
        </div>

        {/* 3x3 Slot Swapper */}
        {mode === "grid3x3" && (
          <div className="space-y-2.5" data-testid="grid-slot-picker">
            <p className="text-[11.5px] font-semibold uppercase tracking-[0.09em] text-white/55">
              Tap a slot to swap titles ({gridSlots.filter(Boolean).length}/9 filled)
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {Array.from({ length: 9 }).map((_, idx) => {
                const slot = gridSlots[idx];
                const isEditing = editingSlot === idx;
                return (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setEditingSlot(isEditing ? null : idx)}
                    className={`press truncate rounded-[12px] border px-2.5 py-2 text-left text-[11.5px] font-medium transition ${
                      isEditing
                        ? "border-[var(--accent)] bg-[var(--accent)]/20 text-white"
                        : "border-white/10 bg-white/[0.04] text-white/80 hover:bg-white/10"
                    }`}
                  >
                    <span className="mr-1 text-[10px] text-white/45">{idx + 1}.</span>
                    {slot ? slot.name : "Pick title"}
                  </button>
                );
              })}
            </div>

            {editingSlot !== null && (
              <div className="max-h-44 overflow-y-auto rounded-[14px] border border-white/15 bg-white/[0.05] p-2">
                <p className="mb-1.5 px-1 text-[11px] font-semibold text-[var(--accent)]">
                  Choose anime for Slot #{editingSlot + 1}
                </p>
                {allLibraryShows.length === 0 ? (
                  <p className="px-1 py-2 text-[12px] text-[var(--ink-soft)]">
                    Add shows to your My List first to populate your 3×3 grid.
                  </p>
                ) : (
                  <div className="space-y-1">
                    {allLibraryShows.map((s) => (
                      <button
                        key={s._id}
                        type="button"
                        onClick={() => assignSlot(editingSlot, s)}
                        className="flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-left text-[12px] text-white/85 transition hover:bg-white/10"
                      >
                        {s.thumbnail && (
                          <img
                            src={s.thumbnail}
                            alt=""
                            className="h-7 w-5 shrink-0 rounded object-cover"
                          />
                        )}
                        <span className="truncate">{s.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
};

export default ShareCardModal;
