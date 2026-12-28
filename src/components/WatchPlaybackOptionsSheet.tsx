import React, { memo } from "react";
import { Link } from "react-router-dom";
import { AiOutlineFullscreen, AiOutlineFullscreenExit } from "react-icons/ai";
import {
  BsCheck2,
  BsChevronRight,
  BsCollectionPlay,
  BsDownload,
  BsGear,
  BsLightningChargeFill,
  BsMoonStarsFill,
  BsPlayBtn,
  BsShieldCheck,
  BsSunFill,
} from "react-icons/bs";
import Sheet from "@/components/Sheet";
import { LightSegmented } from "@/components/ui";
import type { StreamLang } from "@/server/stream";

export interface WatchPlaybackOptionsSheetProps {
  open: boolean;
  onClose: () => void;
  showId: string;
  showName?: string;
  hasBothTracks: boolean;
  lang: StreamLang;
  onChangeLang: (nextLang: StreamLang) => void;
  available: number | null;
  watched: boolean;
  onMarkWatched: () => void;
  onOpenDownload: () => void;
  universalOwnPlayer: boolean;
  onToggleUniversalOwnPlayer: () => void;
  directOnly: boolean;
  onToggleDirectOnly: () => void;
  autoNext: boolean;
  onToggleAutoNext: () => void;
  theater: boolean;
  onToggleTheater: () => void;
  miniplayer: boolean;
  onToggleMiniplayer: () => void;
  lightsOff: boolean;
  onToggleLightsOff: () => void;
}

const WatchPlaybackOptionsSheet = memo(function WatchPlaybackOptionsSheet({
  open,
  onClose,
  showId,
  showName,
  hasBothTracks,
  lang,
  onChangeLang,
  available,
  watched,
  onMarkWatched,
  onOpenDownload,
  universalOwnPlayer,
  onToggleUniversalOwnPlayer,
  directOnly,
  onToggleDirectOnly,
  autoNext,
  onToggleAutoNext,
  theater,
  onToggleTheater,
  miniplayer,
  onToggleMiniplayer,
  lightsOff,
  onToggleLightsOff,
}: WatchPlaybackOptionsSheetProps) {
  return (
    <Sheet
      open={open}
      onClose={onClose}
      eyebrow={showName}
      title="Playback options"
      icon={
        <span className="icon-badge bg-white/10 text-white">
          <BsPlayBtn size={14} />
        </span>
      }
    >
      {hasBothTracks && (
        <div className="mb-2 px-1">
          <p className="px-2.5 pb-2 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-[var(--ink-faint)]">
            Audio
          </p>
          <LightSegmented
            label="Audio"
            className="w-full"
            segments={[
              { id: "sub" as const, label: "Sub — Japanese" },
              { id: "dub" as const, label: "Dub — English" },
            ]}
            value={lang}
            onChange={onChangeLang}
          />
        </div>
      )}

      <div className="space-y-1">
        {available !== null && (
          <MenuRow
            icon={<BsCheck2 size={13} />}
            label={watched ? "Episode marked watched" : "Mark episode watched"}
            hint="For players that don't report playback"
            onClick={onMarkWatched}
            control={null}
          />
        )}
        {available !== null && (
          <MenuRow
            icon={<BsDownload size={13} />}
            label="Download episode"
            hint="Sources for this episode, with direct files where the host allows"
            onClick={onOpenDownload}
            control={<BsChevronRight size={11} className="text-[var(--ink-faint)]" />}
          />
        )}
        <MenuRow
          icon={<BsPlayBtn size={13} />}
          label="Own player for all servers"
          hint="Use Zenkai's Liquid Glass player for every server"
          onClick={onToggleUniversalOwnPlayer}
          control={
            <span className="liquid-switch scale-[0.76]" aria-hidden="true">
              <span className="liquid-switch__thumb" />
            </span>
          }
          pressed={universalOwnPlayer}
          role="switch"
        />
        <MenuRow
          icon={<BsShieldCheck size={13} />}
          label="Strict ad-free mode"
          hint="Only play direct HLS streams — block third-party embed pages"
          onClick={onToggleDirectOnly}
          control={
            <span className="liquid-switch scale-[0.76]" aria-hidden="true">
              <span className="liquid-switch__thumb" />
            </span>
          }
          pressed={directOnly}
          role="switch"
        />
        <MenuRow
          icon={<BsLightningChargeFill size={13} />}
          label="Auto-next"
          hint="Next episode when this ends"
          onClick={onToggleAutoNext}
          control={
            <span className="liquid-switch scale-[0.76]" aria-hidden="true">
              <span className="liquid-switch__thumb" />
            </span>
          }
          pressed={autoNext}
          role="switch"
        />
        <MenuRow
          icon={<PlayModeGlyph on={theater} />}
          label="Theater mode"
          hint="Fill the screen, hide the page (T)"
          onClick={onToggleTheater}
          control={<span className="tnum text-[11px] font-semibold text-[var(--ink-faint)]">{theater ? "On" : "Off"}</span>}
        />
        <MenuRow
          icon={<BsPlayBtn size={13} />}
          label="Miniplayer"
          hint="Float video in corner while browsing episodes (I)"
          onClick={onToggleMiniplayer}
          control={<span className="tnum text-[11px] font-semibold text-[var(--ink-faint)]">{miniplayer ? "On" : "Off"}</span>}
        />
        <MenuRow
          icon={lightsOff ? <BsSunFill size={13} /> : <BsMoonStarsFill size={13} />}
          label={lightsOff ? "Lights on" : "Dim the lights"}
          hint="Darken everything but the video"
          onClick={onToggleLightsOff}
          control={<span className="tnum text-[11px] font-semibold text-[var(--ink-faint)]">{lightsOff ? "On" : "Off"}</span>}
        />
      </div>

      <Link
        to="/settings"
        onClick={onClose}
        className="mt-2 flex items-center gap-2.5 rounded-[14px] border-t border-white/[0.09] px-3.5 py-3 text-[13px] font-medium text-[var(--ink)] transition hover:bg-white/[0.05]"
      >
        <BsGear size={14} className="text-[var(--accent)]" />
        Player & subtitle settings
        <BsChevronRight size={11} className="ml-auto text-[var(--ink-faint)]" />
      </Link>

      <Link
        to={`/anime/${showId}`}
        className="flex items-center gap-2.5 rounded-[14px] px-3.5 py-2.5 text-[13px] font-medium text-[var(--ink)] transition hover:bg-white/[0.05]"
      >
        <BsCollectionPlay size={14} className="text-[var(--ink-soft)]" />
        Series page
        <BsChevronRight size={11} className="ml-auto text-[var(--ink-faint)]" />
      </Link>
    </Sheet>
  );
});

const MenuRow: React.FC<{
  icon: React.ReactNode;
  label: string;
  hint?: string;
  control: React.ReactNode;
  onClick: () => void;
  pressed?: boolean;
  role?: "switch" | "button";
}> = ({ icon, label, hint, control, onClick, pressed, role = "button" }) => (
  <button
    type="button"
    role={role}
    aria-checked={role === "switch" ? pressed : undefined}
    aria-pressed={role === "button" ? pressed : undefined}
    onClick={onClick}
    className="flex w-full items-center gap-2.5 rounded-[14px] px-3 py-2.5 text-left transition hover:bg-white/[0.05]"
  >
    <span className="text-[var(--ink-soft)]">{icon}</span>
    <span className="min-w-0 flex-1">
      <span className="block text-[13px] font-medium text-[var(--ink)]">{label}</span>
      {hint && <span className="block truncate text-[10.5px] text-[var(--ink-faint)]">{hint}</span>}
    </span>
    {control}
  </button>
);

const PlayModeGlyph: React.FC<{ on: boolean }> = ({ on }) =>
  on ? <AiOutlineFullscreenExit size={14} /> : <AiOutlineFullscreen size={14} />;

export default WatchPlaybackOptionsSheet;
