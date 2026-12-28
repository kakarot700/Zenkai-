// ─────────────────────────────────────────────────────────────
//  Shared Passive rAF Scroll Hub
//
//  Consolidates window scroll listeners into a single passive
//  listener + requestAnimationFrame batcher. Caches document
//  scrollHeight and clientHeight via ResizeObserver / resize so
//  scrolling never triggers forced synchronous layout reads.
// ─────────────────────────────────────────────────────────────

export interface ScrollSnapshot {
  scrollY: number;
  maxScroll: number;
  progress: number;
}

export type ScrollListener = (snapshot: ScrollSnapshot) => void;

const listeners = new Set<ScrollListener>();

let mounted = false;
let rafId = 0;
let cachedScrollHeight = 0;
let cachedClientHeight = 0;
let resizeObserver: ResizeObserver | null = null;

function readDocumentMetrics(): void {
  if (typeof document === "undefined") {
    cachedScrollHeight = 0;
    cachedClientHeight = 0;
    return;
  }
  const el = document.documentElement;
  cachedScrollHeight = el ? el.scrollHeight : 0;
  cachedClientHeight = el ? el.clientHeight : typeof window !== "undefined" ? window.innerHeight : 0;
}

function readScrollY(): number {
  if (typeof window === "undefined") return 0;
  if (typeof window.scrollY === "number") return window.scrollY;
  return typeof document !== "undefined" ? document.documentElement?.scrollTop ?? 0 : 0;
}

export function getScrollSnapshot(): ScrollSnapshot {
  if (!mounted) {
    readDocumentMetrics();
  }
  const scrollY = Math.max(0, readScrollY());
  const maxScroll = Math.max(0, cachedScrollHeight - cachedClientHeight);
  const progress = maxScroll > 0 ? Math.min(1, Math.max(0, scrollY / maxScroll)) : 0;
  return { scrollY, maxScroll, progress };
}

function emit(): void {
  rafId = 0;
  const snapshot = getScrollSnapshot();
  listeners.forEach((listener) => {
    listener(snapshot);
  });
}

function scheduleEmit(): void {
  if (rafId) return;
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    rafId = window.requestAnimationFrame(emit);
  } else {
    emit();
  }
}

function onResize(): void {
  readDocumentMetrics();
  scheduleEmit();
}

function mountHub(): void {
  if (mounted || typeof window === "undefined" || typeof document === "undefined") return;
  mounted = true;
  readDocumentMetrics();
  window.addEventListener("scroll", scheduleEmit, { passive: true });
  window.addEventListener("resize", onResize, { passive: true });
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(onResize);
    if (document.documentElement) {
      resizeObserver.observe(document.documentElement);
    }
    if (document.body) {
      resizeObserver.observe(document.body);
    }
  }
}

function unmountHub(): void {
  if (!mounted) return;
  mounted = false;
  if (rafId && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(rafId);
  }
  rafId = 0;
  if (typeof window !== "undefined") {
    window.removeEventListener("scroll", scheduleEmit);
    window.removeEventListener("resize", onResize);
  }
  resizeObserver?.disconnect();
  resizeObserver = null;
}

export function refreshScrollMetrics(): void {
  readDocumentMetrics();
  if (mounted && listeners.size > 0) {
    scheduleEmit();
  }
}

export function subscribeScroll(listener: ScrollListener): () => void {
  listeners.add(listener);
  if (!mounted) {
    mountHub();
  }
  listener(getScrollSnapshot());
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unmountHub();
    }
  };
}
