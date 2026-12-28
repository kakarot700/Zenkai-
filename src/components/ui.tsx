// ─────────────────────────────────────────────────────────────
//  UI primitives
//
//  One optical material across content, controls, and floating overlays.
//  Optical materials live in liquid-glass.css and LiquidGlassSystem.
// ─────────────────────────────────────────────────────────────
import React from "react";
import { BsArrowUp, BsCheckLg, BsMicFill, BsMicMuteFill, BsSearch } from "react-icons/bs";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { cn } from "@/utils/cn";

/* ── icon badge ────────────────────────────────────────────── */
export const IconBadge: React.FC<{
  children: React.ReactNode;
  tone?: "accent" | "ink" | "warm" | "success" | "glass";
  className?: string;
}> = ({ children, tone = "ink", className }) => {
  const tones = {
    accent: "bg-indigo-300/20 text-indigo-100",
    ink: "bg-white/10 text-white",
    warm: "bg-gradient-to-br from-[#f0a870]/30 to-[#df7f5c]/10 text-orange-100",
    success: "bg-emerald-300/15 text-emerald-100",
    glass: "material-inset text-white",
  };
  return <span className={cn("icon-badge", tones[tone], className)}>{children}</span>;
};

/* ── pills ─────────────────────────────────────────────────── */
export const BlackPill: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({
  className,
  children,
  ...rest
}) => (
  <button
    {...rest}
    className={cn(
      "press inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full glass liquid-primary px-4 py-2",
      "text-[13px] font-semibold text-white transition hover:bg-white/15 disabled:opacity-40",
      className
    )}
  >
    {children}
  </button>
);

/** tinted glass pill, sized for card headers */
export const LightPill: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({
  className,
  children,
  ...rest
}) => (
  <button
    {...rest}
    className={cn(
      "press inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full glass liquid-primary px-3.5 py-1.5",
      "text-[12px] font-semibold text-white transition hover:bg-white/15 disabled:opacity-40",
      className
    )}
  >
    {children}
  </button>
);

/** clear glass pill, sized for card headers */
export const GhostPill: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({
  className,
  children,
  ...rest
}) => (
  <button
    {...rest}
    className={cn(
      "glass press inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full px-3.5 py-1.5",
      "text-[12px] font-semibold text-[var(--ink-soft)] transition hover:bg-white/[0.09] hover:text-[var(--ink)]",
      "disabled:opacity-40",
      className
    )}
  >
    {children}
  </button>
);

/** glass pill on the gradient */
export const GlassPill: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({
  className,
  children,
  ...rest
}) => (
  <button
    {...rest}
    className={cn(
      "press glass inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full px-4 py-2",
      "text-[13px] font-semibold text-white transition hover:bg-white/20 disabled:opacity-40",
      className
    )}
  >
    {children}
  </button>
);

/** circular glass icon button */
export const CircleButton: React.FC<
  React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string }
> = ({ label, className, children, ...rest }) => (
  <button
    {...rest}
    aria-label={label}
    title={label}
    className={cn(
      "glass press flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white/85",
      "transition hover:bg-white/20 hover:text-white",
      className
    )}
  >
    {children}
  </button>
);

/* ── chips & labels ────────────────────────────────────────── */
export const Chip: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className,
}) => <span className={cn("chip", className)}>{children}</span>;

export const SuccessChip: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className,
}) => (
  <span className={cn("chip-success", className)}>
    <BsCheckLg size={9} strokeWidth={1.2} />
    {children}
  </span>
);

export const DarkChip: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className,
}) => <span className={cn("chip-dark", className)}>{children}</span>;

export const LabelPill: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className,
}) => <span className={cn("label-pill", className)}>{children}</span>;

/** tiny uppercase group label that sits above a card or rail */
export const GroupLabel: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className,
}) => (
  <p
    className={cn(
      "text-[11px] font-semibold uppercase tracking-[0.11em] text-white/45",
      className
    )}
  >
    {children}
  </p>
);

/* ── the glass information card ────────────────────────────────
   badge · title / meta · right-aligned action, then whatever the
   card is actually about. `flush` drops the body padding so lists
   can own their own rows. */
export const Card: React.FC<{
  title?: React.ReactNode;
  meta?: React.ReactNode;
  badge?: React.ReactNode;
  action?: React.ReactNode;
  children?: React.ReactNode;
  flush?: boolean;
  className?: string;
  /** tighter radius + softer shadow for nested/stacked cards */
  nested?: boolean;
}> = ({ title, meta, badge, action, children, flush, className, nested }) => (
  <section
    className={cn(
      "card-light overflow-hidden",
      nested ? "rounded-[18px] shadow-none ring-1 ring-white/[0.05]" : "rounded-[22px]",
      className
    )}
  >
    {(title || badge || action) && (
      <header
        className={cn(
          "flex flex-wrap items-center gap-3 px-5",
          flush ? "pb-3 pt-5" : "pb-1 pt-5",
          !children && "pb-5"
        )}
      >
        {badge}
        <div className="min-w-0 flex-1">
          {title && (
            <h3 className="truncate text-[15px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
              {title}
            </h3>
          )}
          {meta && <p className="mt-0.5 truncate text-[12px] text-[var(--ink-soft)]">{meta}</p>}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </header>
    )}
    {children && <div className={cn(flush ? "pb-1" : "px-5 pb-5 pt-3")}>{children}</div>}
  </section>
);

/* ── hairline label/value row (Hark's data rows) ───────────── */
export const InfoRow: React.FC<{
  label: React.ReactNode;
  value?: React.ReactNode;
  icon?: React.ReactNode;
  className?: string;
  strong?: boolean;
}> = ({ label, value, icon, className, strong }) => (
  <div
    className={cn(
      "flex items-center justify-between gap-4 border-t py-2.5 text-[13px] first:border-t-0",
      "border-white/[0.06]",
      className
    )}
  >
    <span className="flex min-w-0 items-center gap-2 text-[var(--ink-soft)]">
      {icon}
      <span className="truncate">{label}</span>
    </span>
    {value !== undefined && (
      <span
        className={cn(
          "tnum shrink-0 tabular-nums",
          strong ? "text-[15px] font-semibold text-[var(--ink)]" : "font-semibold text-[var(--ink)]"
        )}
      >
        {value}
      </span>
    )}
  </div>
);

/** a list row inside a glass card: thumb · title/meta · right slot */
export const ListRow: React.FC<{
  thumb?: string | null;
  title: React.ReactNode;
  meta?: React.ReactNode;
  right?: React.ReactNode;
  onClick?: () => void;
  to?: string;
  className?: string;
}> = ({ thumb, title, meta, right, onClick, className }) => (
  <div
    className={cn(
      "flex items-center gap-3.5 rounded-[16px] px-3 py-2.5 transition",
      (onClick || className?.includes("cursor")) && "hover:bg-white/[0.035]",
      className
    )}
  >
    {thumb !== undefined && (
      <span className="h-[56px] w-10 shrink-0 overflow-hidden rounded-[10px] bg-white/[0.06]">
        {thumb && (
          <img
            src={thumb}
            alt=""
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover"
          />
        )}
      </span>
    )}
    <div className="min-w-0 flex-1">
      <p className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--ink)]">
        {title}
      </p>
      {meta && <p className="mt-0.5 truncate text-[12px] text-[var(--ink-soft)]">{meta}</p>}
    </div>
    {right}
  </div>
);

/* ── mini panel: the small live card of the dashboard ──────── */
export const Panel: React.FC<{
  icon?: React.ReactNode;
  label: string;
  value: React.ReactNode;
  meta?: React.ReactNode;
  onClick?: () => void;
  className?: string;
}> = ({ icon, label, value, meta, onClick, className }) => {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      onClick={onClick}
      className={cn(
        "material-panel dashboard-panel flex w-full flex-col items-start text-left transition",
        onClick && "press",
        className
      )}
    >
      <div className="flex w-full items-center gap-2">
        {icon && <span className="text-white/70">{icon}</span>}
        <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--ink-faint)]">
          {label}
        </span>
      </div>
      <span className="tnum mt-2.5 text-[27px] font-semibold leading-none tracking-[-0.03em] text-white">
        {value}
      </span>
      {meta && <span className="mt-1.5 w-full truncate text-[12px] text-[var(--ink-soft)]">{meta}</span>}
    </Tag>
  );
};

/* ── actionable card ───────────────────────────────────────── */
export const ActionCard: React.FC<{
  icon: React.ReactNode;
  title: React.ReactNode;
  description: string;
  action?: React.ReactNode;
  className?: string;
}> = ({ icon, title, description, action, className }) => (
  <div className={cn("material-panel home-action-card transition", className)}>
    <div className="flex items-start gap-3">
      <IconBadge tone="glass">{icon}</IconBadge>
      <div className="min-w-0 flex-1">
        <p className="text-[14px] font-semibold leading-snug tracking-[-0.015em] text-white">
          {title}
        </p>
        <p className="mt-0.5 text-[12.5px] leading-relaxed text-[var(--ink-soft)]">{description}</p>
        {action && <div className="mt-3">{action}</div>}
      </div>
    </div>
  </div>
);

/* ── segmented control ─────────────────────────────────────── */
export interface Segment<T extends string> {
  id: T;
  /** text, or an icon for the compact two-glyph layouts */
  label: React.ReactNode;
}

interface SegmentedProps<T extends string> {
  segments: Segment<T>[];
  value: T;
  onChange: (id: T) => void;
  className?: string;
  size?: "sm" | "md";
  label?: string;
}

function SlidingSegments<T extends string>({
  segments, value, onChange, className, size = "md", label = "Options", light = false,
}: SegmentedProps<T> & { light?: boolean }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const metricsRef = React.useRef<Map<string, { x: number; width: number; height: number }>>(new Map());
  const baseWidth = size === "sm" ? 80 : 100;
  const [lens, setLens] = React.useState({ x: 5, width: 0, height: 34 });
  const keys = segments.map((s) => s.id).join(":");

  const syncMetrics = React.useCallback((activeId: string) => {
    const container = ref.current;
    if (!container) return;
    const buttons = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    const map = metricsRef.current;
    map.clear();
    buttons.forEach((button) => {
      const id = button.dataset.segmentId;
      if (!id) return;
      map.set(id, {
        x: button.offsetLeft,
        width: button.offsetWidth,
        height: button.offsetHeight,
      });
    });
    const next = map.get(activeId);
    if (!next) return;
    setLens((previous) =>
      previous.x === next.x && previous.width === next.width && previous.height === next.height
        ? previous
        : next
    );
  }, []);

  React.useEffect(() => {
    const container = ref.current;
    if (!container) return;
    const measureAll = () => {
      const active = container.querySelector<HTMLElement>('[aria-selected="true"]');
      const activeId = active?.dataset.segmentId ?? "";
      syncMetrics(activeId);
    };
    const rafId = window.requestAnimationFrame(measureAll);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measureAll) : null;
    if (observer) {
      observer.observe(container, { box: "border-box" });
      container.querySelectorAll("button").forEach((button) => observer.observe(button, { box: "border-box" }));
    }
    window.addEventListener("resize", measureAll);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", measureAll);
    };
  }, [keys, size, syncMetrics]);

  React.useEffect(() => {
    const cached = metricsRef.current.get(value);
    if (cached && cached.width > 0) {
      setLens((previous) =>
        previous.x === cached.x && previous.width === cached.width && previous.height === cached.height
          ? previous
          : cached
      );
      return;
    }
    const rafId = window.requestAnimationFrame(() => syncMetrics(value));
    return () => window.cancelAnimationFrame(rafId);
  }, [value, syncMetrics]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (segments.length === 0) return;
    const current = segments.findIndex((s) => s.id === value);
    let next = current;
    if (event.key === "ArrowRight") next = (current + 1) % segments.length;
    else if (event.key === "ArrowLeft") next = (current - 1 + segments.length) % segments.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = segments.length - 1;
    else return;
    event.preventDefault();
    onChange(segments[next].id);
    ref.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus({ preventScroll: true });
  };

  const scaleX = lens.width > 0 ? lens.width / baseWidth : 0;

  return (
    <div ref={ref} role="tablist" aria-label={label} onKeyDown={onKeyDown}
      className={cn("liquid-segmented", light ? "liquid-segmented--light" : "glass", size === "sm" && "liquid-segmented--sm", className)}>
      <span aria-hidden="true" className="liquid-selection" style={{
        width: baseWidth,
        height: lens.height,
        transformOrigin: "left center",
        transform: `translate3d(${lens.x}px, 0, 0) scaleX(${scaleX})`,
        opacity: lens.width ? 1 : 0,
      }} />
      {segments.map((segment) => (
        <button key={segment.id} data-segment-id={segment.id} type="button" role="tab" aria-selected={segment.id === value}
          tabIndex={segment.id === value ? 0 : -1}
          onClick={() => onChange(segment.id)} className="liquid-segment">
          {segment.label}
        </button>
      ))}
    </div>
  );
}

export function Segmented<T extends string>(props: SegmentedProps<T>) {
  return <SlidingSegments {...props} />;
}

/** Content-level segments are thin overlays, not another glass layer. */
export function LightSegmented<T extends string>(props: SegmentedProps<T>) {
  return <SlidingSegments {...props} light size="sm" />;
}

/* ── the composer ──────────────────────────────────────────────
   A live, refractive capsule. Only the backdrop bends; text stays crisp. */
export const Composer: React.FC<{
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
  actionLabel?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  onFocus?: () => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  autoComplete?: string;
  ariaExpanded?: boolean;
  ariaControls?: string;
  ariaActiveDescendant?: string;
  inputRole?: string;
}> = ({
  value,
  onChange,
  onSubmit,
  placeholder = "Search anime, or ask for something to watch",
  className,
  autoFocus,
  actionLabel = "Search",
  inputRef,
  onFocus,
  onKeyDown,
  autoComplete = "off",
  ariaExpanded,
  ariaControls,
  ariaActiveDescendant,
  inputRole,
}) => {
  const voice = useVoiceInput(onChange);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className={cn(
        "glass-strong liquid-composer flex w-full items-center",
        className
      )}
    >
      <BsSearch size={15} className="shrink-0 text-white/65" />
      <input
        ref={inputRef}
        value={value}
        autoFocus={autoFocus}
        autoComplete={autoComplete}
        role={inputRole}
        aria-expanded={ariaExpanded}
        aria-controls={ariaControls}
        aria-activedescendant={ariaActiveDescendant}
        aria-autocomplete={inputRole === "combobox" ? "list" : undefined}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="min-w-0 flex-1 bg-transparent text-[14.5px] text-white placeholder-white/50 outline-none"
      />
      {voice.supported && (
        <button
          type="button"
          data-testid="composer-voice-button"
          aria-label={voice.listening ? "Stop voice search" : "Voice search"}
          aria-pressed={voice.listening}
          className={cn(
            "liquid-composer__voice press flex shrink-0 items-center justify-center rounded-full transition",
            voice.listening
              ? "animate-pulse bg-[var(--accent)]/30 text-white ring-2 ring-[var(--accent)]/60"
              : "text-white/80 hover:text-white"
          )}
          onClick={voice.toggle}
        >
          {voice.listening ? <BsMicMuteFill size={13} /> : <BsMicFill size={13} />}
        </button>
      )}
      <button
        type="submit"
        aria-label={actionLabel}
        className="liquid-primary liquid-composer__submit press flex shrink-0 items-center justify-center gap-1.5 rounded-full px-4 text-[13px] font-semibold transition"
      >
        <BsArrowUp size={13} strokeWidth={0.7} />
        <span className="hidden sm:inline">{actionLabel}</span>
      </button>
    </form>
  );
};

/* ── empty state ───────────────────────────────────────────── */
export const EmptyState: React.FC<{
  title: string;
  description: string;
  action?: React.ReactNode;
  icon?: React.ReactNode;
}> = ({ title, description, action, icon }) => (
  <div className="card-light flex flex-col items-center gap-3 rounded-[22px] px-6 py-14 text-center">
    {icon && <IconBadge tone="accent">{icon}</IconBadge>}
    <p className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--ink)]">{title}</p>
    <p className="max-w-sm text-[13px] leading-relaxed text-[var(--ink-soft)]">{description}</p>
    {action && <div className="mt-2">{action}</div>}
  </div>
);

/* ── skeletons ─────────────────────────────────────────────── */
export const PosterSkeleton: React.FC<{ className?: string }> = ({ className }) => (
  <div className={cn("aspect-[2/3] w-full rounded-[18px] bg-white/[0.07]", className)} />
);

export const LineSkeleton: React.FC<{ className?: string; dark?: boolean }> = ({
  className,
  dark,
}) => (
  <div
    className={cn(
      "h-3 rounded-full",
      dark ? "animate-pulse bg-white/[0.07]" : "animate-pulse bg-white/[0.09]",
      className
    )}
  />
);
