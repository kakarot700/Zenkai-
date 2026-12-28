// ─────────────────────────────────────────────────────────────
//  Lazy-Loaded Spoiler-Safe Recap & Pause-Time "Who Is That?" Sheet
//
//  Powered by `src/lib/spoilerSafeRecap.ts` with a strict
//  `episode <= currentEpisode` spoiler barrier.
// ─────────────────────────────────────────────────────────────

import { memo, useMemo, useState } from "react";
import { BsClockHistory, BsPeople, BsShieldCheck } from "react-icons/bs";
import Sheet from "@/components/Sheet";
import { LightSegmented } from "@/components/ui";
import {
  buildPreviouslyOnRecap,
  buildWhoIsThatCastSheet,
  resolveRecapSheetTabs,
  type SpoilerSafeSeriesData,
} from "@/lib/spoilerSafeRecap";

export interface SpoilerSafeRecapSheetProps {
  open: boolean;
  onClose: () => void;
  seriesData: SpoilerSafeSeriesData;
  currentEpisode: number;
}

type RecapTab = "recap" | "cast";

const SpoilerSafeRecapSheet = memo(function SpoilerSafeRecapSheet({
  open,
  onClose,
  seriesData,
  currentEpisode,
}: SpoilerSafeRecapSheetProps) {
  const [tab, setTab] = useState<RecapTab>("recap");

  const recap = useMemo(
    () => buildPreviouslyOnRecap(seriesData, currentEpisode, { lookbackEpisodes: 3 }),
    [seriesData, currentEpisode]
  );

  const castSheet = useMemo(
    () => buildWhoIsThatCastSheet(seriesData, currentEpisode),
    [seriesData, currentEpisode]
  );

  const tabState = useMemo(
    () => resolveRecapSheetTabs(recap, castSheet),
    [recap, castSheet]
  );
  const activeTab: RecapTab = tabState.showSwitcher ? tab : tabState.defaultTab;
  const hasAnyContent = tabState.showRecapTab || tabState.showCastTab;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={`Spoiler-Safe Guide · Ep ${currentEpisode}`}
    >
      <div className="space-y-4 text-sm text-white" data-testid="spoiler-safe-recap-sheet">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-400/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <BsShieldCheck className="h-3.5 w-3.5 shrink-0" />
            Strict Spoiler Barrier Active (capped at Ep {currentEpisode})
          </span>
          <span className="text-emerald-200/75">Zero future-episode leaks</span>
        </div>

        {tabState.showSwitcher && (
          <LightSegmented
            label="Spoiler-Safe Guide view"
            value={activeTab}
            onChange={setTab}
            segments={[
              { id: "recap" as const, label: "Previously On…" },
              { id: "cast" as const, label: "Who Is That?" },
            ]}
          />
        )}

        {!hasAnyContent ? (
          <p
            data-testid="spoiler-safe-empty-state"
            className="rounded-xl border border-white/10 bg-white/5 p-3.5 text-xs text-white/70"
          >
            {currentEpisode <= 1
              ? "You are at Episode 1 — no prior episode summaries or cast metadata are available for this title yet."
              : "No prior episode summaries or cast metadata are available for this title yet."}
          </p>
        ) : activeTab === "recap" ? (
          <div className="space-y-3" data-testid="spoiler-safe-recap-section">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-white/70">
              <BsClockHistory className="h-3.5 w-3.5" />
              <span>{recap.headline}</span>
            </div>
            <ul className="space-y-2.5">
              {recap.entries.map((entry) => (
                <li
                  key={entry.episode}
                  className="rounded-xl border border-white/10 bg-white/5 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">
                      Ep {entry.episode} · {entry.title}
                    </span>
                    {entry.arcName && (
                      <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] text-white/75">
                        {entry.arcName}
                      </span>
                    )}
                  </div>
                  {entry.summary && (
                    <p className="mt-1.5 text-xs leading-relaxed text-white/75">
                      {entry.summary}
                    </p>
                  )}
                  {entry.keyEvents.length > 0 && (
                    <ul className="mt-2 space-y-1 border-t border-white/10 pt-2">
                      {entry.keyEvents.map((ev, i) => (
                        <li key={i} className="text-[11px] text-white/80">
                          • {ev.text}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="space-y-3" data-testid="spoiler-safe-cast-section">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-white/70">
              <BsPeople className="h-3.5 w-3.5" />
              <span>
                Characters Introduced Through Ep {currentEpisode} ({castSheet.characters.length})
              </span>
            </div>
            <ul className="space-y-2.5">
              {castSheet.characters.map((ch) => (
                <li
                  key={ch.id}
                  data-testid="spoiler-safe-cast-card"
                  className="rounded-xl border border-white/10 bg-white/5 p-3"
                >
                  <div className="flex items-start gap-3">
                    {ch.imageUrl && (
                      <img
                        src={ch.imageUrl}
                        alt={ch.name}
                        loading="lazy"
                        className="h-11 w-11 shrink-0 rounded-lg object-cover ring-1 ring-white/10"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-semibold text-white">{ch.name}</span>
                          {ch.nativeName && (
                            <span className="ml-1.5 text-xs text-white/55">{ch.nativeName}</span>
                          )}
                        </div>
                        {ch.status !== "unknown" && (
                          <span className="shrink-0 rounded-full border border-white/15 bg-white/10 px-2 py-0.5 text-[10px] capitalize text-white/80">
                            {ch.status}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-white/75">{ch.description}</p>
                      <div className="mt-2 flex flex-wrap gap-1.5 text-[10px] text-white/65">
                        <span>First seen Ep {ch.firstSeenEpisode}</span>
                        {ch.role && <span>· {ch.role}</span>}
                        {ch.faction && <span>· {ch.faction}</span>}
                      </div>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Sheet>
  );
});

export default SpoilerSafeRecapSheet;
