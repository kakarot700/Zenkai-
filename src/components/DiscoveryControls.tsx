import React from "react";
import { BsCheckLg, BsEyeSlash, BsLightningChargeFill, BsStars } from "react-icons/bs";
import {
  VIBES,
  type SmartFilterState,
  type VibeId,
} from "@/lib/tasteEngine";

interface VibePickerProps {
  selected: VibeId | null;
  onChange: (next: VibeId | null) => void;
  className?: string;
}

export const VibePicker: React.FC<VibePickerProps> = ({
  selected,
  onChange,
  className,
}) => {
  return (
    <div className={className} data-testid="vibe-picker">
      <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.11em] text-white/55">
        <BsStars size={11} className="text-[var(--accent)]" />
        <span>Pick a vibe</span>
      </div>
      <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
        {VIBES.map((vibe) => {
          const active = selected === vibe.id;
          return (
            <button
              key={vibe.id}
              type="button"
              aria-pressed={active}
              onClick={() => onChange(active ? null : vibe.id)}
              title={vibe.tagline}
              className={`press shrink-0 rounded-full px-3.5 py-1.5 text-[12px] font-semibold transition ${
                active
                  ? "glass liquid-primary text-[var(--ink)]"
                  : "glass-soft text-white/80 hover:bg-white/20 hover:text-white"
              }`}
            >
              {vibe.label}
            </button>
          );
        })}
      </div>
    </div>
  );
};

interface SmartFilterBarProps {
  filters: SmartFilterState;
  onChange: (next: SmartFilterState) => void;
  className?: string;
}

export const SmartFilterBar: React.FC<SmartFilterBarProps> = ({
  filters,
  onChange,
  className,
}) => {
  const toggle = (key: keyof SmartFilterState) => {
    onChange({ ...filters, [key]: !filters[key] });
  };

  const chips: Array<{
    key: keyof SmartFilterState;
    label: string;
    icon: React.ReactNode;
  }> = [
    {
      key: "hideInMyList",
      label: "Hide Watched / In My List",
      icon: <BsEyeSlash size={11} />,
    },
    {
      key: "completedOnly",
      label: "Completed Airing Only",
      icon: <BsCheckLg size={11} />,
    },
    {
      key: "shortBingeOnly",
      label: "Short Binge ≤13 eps",
      icon: <BsLightningChargeFill size={10} />,
    },
  ];

  return (
    <div
      className={`flex flex-wrap items-center gap-2 ${className ?? ""}`}
      data-testid="smart-filter-bar"
    >
      {chips.map((chip) => {
        const active = filters[chip.key];
        return (
          <button
            key={chip.key}
            type="button"
            aria-pressed={active}
            onClick={() => toggle(chip.key)}
            className={`press inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium transition ${
              active
                ? "glass liquid-primary text-[var(--ink)]"
                : "glass-soft text-white/80 hover:bg-white/18 hover:text-white"
            }`}
          >
            {chip.icon}
            <span>{chip.label}</span>
          </button>
        );
      })}
    </div>
  );
};
