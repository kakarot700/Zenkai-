import React, { useEffect, useRef, useState } from "react";
import { BsCheckCircleFill, BsInfoCircleFill, BsX, BsXCircleFill } from "react-icons/bs";
import useToasts, { type Toast } from "@/lib/toast";

const ToastCard: React.FC<{ toast: Toast; onDismiss: (id: number) => void }> = ({
  toast,
  onDismiss,
}) => {
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef(toast.duration);
  const startedAtRef = useRef(Date.now());

  useEffect(() => {
    if (paused) return;
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => {
      onDismiss(toast.id);
    }, Math.max(400, remainingRef.current));
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    };
  }, [paused, toast.id, onDismiss]);

  return (
    <div
      role="status"
      aria-live="polite"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className="glass-strong liquid-light pointer-events-auto flex w-full items-center gap-3 rounded-[22px] px-4 py-3 text-left text-[13px] text-[var(--ink)] shadow-[0_18px_50px_-20px_rgba(4,12,26,0.85)] animate-[fadeup_0.28s_ease]"
    >
      <span className="shrink-0">
        {toast.kind === "success" ? (
          <BsCheckCircleFill className="text-[var(--success)]" size={16} />
        ) : toast.kind === "error" ? (
          <BsXCircleFill className="text-rose-300" size={16} />
        ) : (
          <BsInfoCircleFill className="text-[var(--accent)]" size={16} />
        )}
      </span>

      <div className="min-w-0 flex-1">
        <p className="truncate font-semibold leading-snug text-[var(--ink)]">{toast.message}</p>
        {toast.detail && (
          <p className="mt-0.5 truncate text-[11.5px] leading-snug text-[var(--ink-soft)]">
            {toast.detail}
          </p>
        )}
      </div>

      {toast.action && (
        <button
          type="button"
          onClick={() => {
            toast.action?.onClick();
            onDismiss(toast.id);
          }}
          className="press shrink-0 rounded-full bg-white/[0.12] px-3 py-1.5 text-[11.5px] font-semibold text-white transition hover:bg-white/[0.2]"
        >
          {toast.action.label}
        </button>
      )}

      <button
        type="button"
        onClick={() => onDismiss(toast.id)}
        aria-label="Dismiss notification"
        className="press -mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--ink-soft)] transition hover:bg-white/10 hover:text-white"
      >
        <BsX size={16} />
      </button>
    </div>
  );
};

const Toaster: React.FC = () => {
  const toasts = useToasts((s) => s.toasts);
  const remove = useToasts((s) => s.remove);

  if (toasts.length === 0) return null;

  return (
    <section
      aria-label="Notifications"
      className="pointer-events-none fixed bottom-24 left-1/2 z-[90] flex w-[92vw] max-w-md -translate-x-1/2 flex-col gap-2 md:bottom-6"
    >
      {toasts.map((t) => (
        <ToastCard key={t.id} toast={t} onDismiss={remove} />
      ))}
    </section>
  );
};

export default Toaster;
