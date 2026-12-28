import React, { lazy, Suspense, useCallback, useRef, useState } from "react";
import { BsChevronDown, BsStars } from "react-icons/bs";
import { qualityBadgeClasses, type QualityBadgeTone } from "@/lib/sourceQuality";
import { getServer, type ServerHealth, type StreamLang } from "@/server/stream";

const ServerPickerPanel = lazy(() => import("@/components/ServerPickerPanel"));

interface ServerPickerProps {
  ids: { malId: number | null; aniListId: number | null };
  ep: number | string;
  lang: StreamLang;
  mode: string; // "auto" or a specific server id
  activeId: string | null; // the server actually in the player right now
  onSelect: (mode: string) => void;
  results: ServerHealth[];
  /** sources that were tried for this episode and did not play it */
  failed?: string[];
  probing: boolean;
  rescan: () => void;
  qualityBadge?: { label: string; tone: QualityBadgeTone } | null;
}

const ServerPicker: React.FC<ServerPickerProps> = ({
  ids,
  ep,
  lang,
  mode,
  activeId,
  onSelect,
  results,
  failed = [],
  probing,
  rescan,
  qualityBadge,
}) => {
  const [open, setOpen] = useState(false);
  const [compactOpen, setCompactOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const current = activeId ? getServer(activeId) : null;
  const activeHealth = activeId ? results.find((r) => r.id === activeId) : undefined;
  const auto = mode === "auto";
  const unprobed = !probing && results.length === 0;
  const label = current ? current.label : auto ? "Auto-pilot" : "Choose server";

  const dotClass = !activeHealth
    ? unprobed
      ? "bg-[var(--success)]"
      : "bg-white/40"
    : activeHealth.ok
      ? (activeHealth.latency ?? 9999) < 900
        ? "bg-[var(--success)]"
        : "bg-amber-300"
      : "bg-rose-300";

  const choose = useCallback(
    (target: string) => {
      onSelect(target);
      setCompactOpen(false);
      setOpen(false);
    },
    [onSelect]
  );

  const closeCompact = useCallback(() => setCompactOpen(false), []);
  const closeSheet = useCallback(() => setOpen(false), []);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          if (window.matchMedia("(min-width: 768px)").matches) setCompactOpen((v) => !v);
          else setOpen(true);
        }}
        className="glass watch-server-trigger press"
        aria-haspopup="dialog"
        aria-expanded={open || compactOpen}
        aria-label={`Playback source: ${label}. Open the server list`}
        title={auto ? "Auto-pilot server choice" : `Pinned: ${label}`}
      >
        {auto ? (
          <BsStars size={14} className="shrink-0 text-[var(--accent)]" />
        ) : (
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
        )}
        <span className="watch-server-trigger__name">{label}</span>
        {qualityBadge && (
          <span
            data-testid="server-quality-badge"
            className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9.5px] font-bold tracking-wide uppercase ${qualityBadgeClasses(qualityBadge.tone)}`}
          >
            {qualityBadge.label}
          </span>
        )}
        <span className={`watch-server-trigger__status ${dotClass}`} aria-hidden="true" />
        <BsChevronDown size={10} className="watch-server-trigger__chevron" />
      </button>

      {(open || compactOpen) && (
        <Suspense fallback={null}>
          <ServerPickerPanel
            ids={ids}
            ep={ep}
            lang={lang}
            mode={mode}
            activeId={activeId}
            results={results}
            failed={failed}
            probing={probing}
            rescan={rescan}
            open={open}
            compactOpen={compactOpen}
            triggerRef={triggerRef}
            onSelect={choose}
            onCloseCompact={closeCompact}
            onCloseSheet={closeSheet}
          />
        </Suspense>
      )}
    </>
  );
};

export default ServerPicker;
