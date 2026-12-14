import { useEffect, useId, useState } from "react";
import { boundWindow, formatClock, formatLength, parseClock } from "@/lib/clip";

interface ClipPickerProps {
  /** the episode's length in seconds, when the player says */
  duration: number | null;
  start: number;
  end: number;
  onChange: (window: { start: number; end: number }) => void;
  disabled?: boolean;
}

/**
 * The clip window, twice over: a timeline you can drag and two fields you can
 * type into. They are the same numbers — `clip.ts` reads and writes both — so
 * a viewer who knows the timestamp types it, and one who doesn't scrolls to
 * the moment they remember.
 */
export default function ClipPicker({ duration, start, end, onChange, disabled }: ClipPickerProps) {
  const id = useId();
  const [startText, setStartText] = useState(() => formatClock(start));
  const [endText, setEndText] = useState(() => formatClock(end));
  const [problem, setProblem] = useState<"start" | "end" | null>(null);

  // A drag changes the number; the text follows unless it already says it.
  useEffect(() => {
    if (parseClock(startText) !== start) setStartText(formatClock(start));
  }, [start, startText]);
  useEffect(() => {
    if (parseClock(endText) !== end) setEndText(formatClock(end));
  }, [end, endText]);

  const known = Boolean(duration && duration > 0);
  // Without a length, the timeline still works — it is just labelled in
  // minutes rather than ending exactly at the credits.
  const max = known ? Math.ceil(duration!) : Math.max(1800, Math.ceil(end / 60) * 60);
  const percent = (value: number) => `${Math.min(100, Math.max(0, (value / max) * 100))}%`;
  const length = Math.max(0, end - start);

  const move = (nextStart: number, nextEnd: number) => {
    const window = boundWindow(nextStart, nextEnd, known ? duration : null);
    setProblem(null);
    onChange(window);
  };

  const commit = (field: "start" | "end", text: string) => {
    const seconds = parseClock(text);
    if (seconds === null) {
      setProblem(field);
      return;
    }
    const other = field === "start" ? end : start;
    if (field === "start" ? seconds >= end : seconds <= start) {
      setProblem(field);
      // Still move the field to where the drag would put it, so the message
      // explains itself rather than the value silently snapping back.
      if (field === "start") move(Math.max(0, Math.min(seconds, end - 1)), end);
      else move(start, Math.max(start + 1, seconds));
      return;
    }
    setProblem(null);
    if (field === "start") move(seconds, other);
    else move(other, seconds);
  };

  const fieldClass = (field: "start" | "end") =>
    `mt-1 w-full rounded-full bg-white/[0.06] px-3 py-2 text-[12.5px] font-medium tabular-nums text-[var(--ink)] outline-none ring-1 ring-inset transition focus:bg-white/[0.1] ${
      problem === field ? "ring-[#ffb4a8]" : "ring-transparent"
    }`;

  return (
    <div className="mt-2.5 rounded-[14px] bg-white/[0.04] px-3 pb-3 pt-2.5">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-faint)]">
          Clip
        </p>
        <p className="text-[11.5px] font-medium tabular-nums text-[var(--ink-soft)]">
          {formatClock(start)} → {formatClock(end)} · {formatLength(length)} long
        </p>
      </div>

      {/* Two range inputs over one track: the thumbs are the only part that
          takes a pointer, so either end can be grabbed at any overlap. */}
      <div className="clip-track relative mt-3 h-5 select-none">
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-white/12" />
        <div
          className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-[var(--success)]/80"
          style={{ left: percent(start), right: `calc(100% - ${percent(end)})` }}
        />
        <input
          type="range"
          aria-label="Clip start"
          min={0}
          max={max}
          step={1}
          value={start}
          disabled={disabled}
          onChange={(event) => move(Number(event.target.value), end)}
          className="absolute inset-x-0 top-1/2 h-5 w-full -translate-y-1/2"
        />
        <input
          type="range"
          aria-label="Clip end"
          min={0}
          max={max}
          step={1}
          value={end}
          disabled={disabled}
          onChange={(event) => move(start, Number(event.target.value))}
          className="absolute inset-x-0 top-1/2 h-5 w-full -translate-y-1/2"
        />
      </div>

      <div className="mt-1 flex justify-between text-[10px] tabular-nums text-[var(--ink-faint)]">
        <span>0:00</span>
        <span>{known ? formatClock(duration!) : "length unknown — drag or type"}</span>
      </div>

      <div className="mt-2 flex items-end gap-2">
        <label htmlFor={`${id}-start`} className="flex-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-faint)]">
          From
          <input
            id={`${id}-start`}
            value={startText}
            disabled={disabled}
            onChange={(event) => {
              setStartText(event.target.value);
              if (parseClock(event.target.value) !== null) commit("start", event.target.value);
            }}
            onBlur={() => {
              if (parseClock(startText) === null) {
                setStartText(formatClock(start));
                setProblem(null);
              }
            }}
            placeholder="0:00"
            className={fieldClass("start")}
          />
        </label>
        <label htmlFor={`${id}-end`} className="flex-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-faint)]">
          To
          <input
            id={`${id}-end`}
            value={endText}
            disabled={disabled}
            onChange={(event) => {
              setEndText(event.target.value);
              if (parseClock(event.target.value) !== null) commit("end", event.target.value);
            }}
            onBlur={() => {
              if (parseClock(endText) === null) {
                setEndText(formatClock(end));
                setProblem(null);
              }
            }}
            placeholder="1:30"
            className={fieldClass("end")}
          />
        </label>
      </div>

      {problem && (
        <p className="mt-1.5 text-[11px] text-[#ffb4a8]">
          {problem === "start"
            ? `From has to come before To — the clip is ${formatClock(start)} → ${formatClock(end)}.`
            : `To has to come after From and inside the episode — the clip is ${formatClock(start)} → ${formatClock(end)}.`}
        </p>
      )}

      {/* Typing a timestamp is how a viewer who knows the moment works; this
          arms them with the cut points without leaving the sheet. */}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {[
          { label: "First 30s", start: 0, end: 30 },
          { label: "First minute", start: 0, end: 60 },
          { label: "Last minute", start: Math.max(0, (duration ?? 0) - 60), end: duration ?? 0 },
        ]
          .filter((preset) => preset.end > preset.start && (!known || preset.end <= duration!))
          .map((preset) => (
            <button
              key={preset.label}
              type="button"
              disabled={disabled}
              onClick={() => move(preset.start, preset.end)}
              className="press rounded-full bg-white/[0.07] px-2.5 py-1 text-[10.5px] font-semibold text-[var(--ink-soft)] transition hover:bg-white/15 hover:text-white disabled:opacity-40"
            >
              {preset.label}
            </button>
          ))}
      </div>
    </div>
  );
}
