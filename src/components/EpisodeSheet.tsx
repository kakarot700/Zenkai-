import React from "react";
import { BsGrid3X3Gap, BsListUl } from "react-icons/bs";
import Sheet from "./Sheet";
import { LightSegmented } from "./ui";
import { EpisodeGrid, EpisodeList, type EpisodeView } from "./EpisodePicker";
import type { EpisodeInfo } from "@/server/allanime";

export interface EpisodeSheetProps {
  episodes: number[];
  ep: number;
  watched: Set<number>;
  onPick: (ep: number) => void;
  open: boolean;
  onClose: () => void;
  showName: string;
  view: EpisodeView;
  onView: (view: EpisodeView) => void;
  epInfos: Map<number, EpisodeInfo>;
  langLabel: string;
}

const viewSegments = [
  { id: "grid" as const, label: <BsGrid3X3Gap size={13} aria-hidden="true" /> },
  { id: "list" as const, label: <BsListUl size={14} aria-hidden="true" /> },
];

/** The full episode picker as a sheet (lazy-loaded on demand). */
const EpisodeSheet: React.FC<EpisodeSheetProps> = ({
  open,
  onClose,
  showName,
  view,
  onView,
  epInfos,
  langLabel,
  ...common
}) => (
  <Sheet
    open={open}
    onClose={onClose}
    eyebrow={showName}
    title="Episodes"
    icon={
      <span className="icon-badge bg-white/10 text-[11px] font-bold text-white">EP</span>
    }
    footer={
      <div className="flex items-center justify-between gap-3">
        <p className="text-[11.5px] text-[var(--ink-soft)]">
          <span className="font-semibold text-[var(--ink)]">{common.watched.size}</span> of{" "}
          {common.episodes.length} watched · {langLabel}
        </p>
        <LightSegmented
          label="Episode layout"
          segments={viewSegments}
          value={view}
          onChange={(next) => onView(next)}
        />
      </div>
    }
  >
    {common.episodes.length === 0 ? (
      <p className="px-3 py-10 text-center text-[13px] text-[var(--ink-soft)]">
        No episodes on this audio track yet.
      </p>
    ) : view === "grid" ? (
      <EpisodeGrid
        {...common}
        onPick={(n) => {
          common.onPick(n);
          onClose();
        }}
      />
    ) : (
      <EpisodeList
        {...common}
        epInfos={epInfos}
        onPick={(n) => {
          common.onPick(n);
          onClose();
        }}
      />
    )}
  </Sheet>
);

export default EpisodeSheet;
