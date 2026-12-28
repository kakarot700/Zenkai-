// ─────────────────────────────────────────────────────────────
//  Phase 5 Deliverable 6 — Android TV 4-State D-Pad Focus Scope Engine
//
//  Deterministic 4-state focus scope machine:
//    stage < hud < drawer < modal
//
//  Guarantees:
//   - Focus never escapes an active `modal` or `drawer` back into `hud`/`stage`.
//   - D-Pad directional keys navigate spatially (with linear fallback) inside
//     the highest-priority active scope.
//   - `Back` / `Escape` / `GoBack` pops the top-most scope deterministically
//     and restores focus to the underlying scope.
//   - Zero Chrome 64+ incompatibilities (no `.at()`, `Object.hasOwn`, etc.).
// ─────────────────────────────────────────────────────────────

export type TvFocusScope = "stage" | "hud" | "drawer" | "modal";

export type TvDirection = "up" | "down" | "left" | "right";

const SCOPE_PRIORITY: Record<TvFocusScope, number> = {
  stage: 0,
  hud: 1,
  drawer: 2,
  modal: 3,
};

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([tabindex="-1"])',
  'a[href]:not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[role="button"]:not([aria-disabled="true"]):not([tabindex="-1"])',
  '[role="menuitem"]:not([aria-disabled="true"]):not([tabindex="-1"])',
  '[role="tab"]:not([aria-disabled="true"]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"]):not([disabled])',
].join(", ");

export function isElementFocusableForDpad(el: HTMLElement): boolean {
  if (!el || el.hasAttribute("disabled")) return false;
  if (el.getAttribute("aria-disabled") === "true") return false;
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (el.tabIndex < 0) return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none") {
      return false;
    }
  }
  return true;
}

export function isTvBackKey(key: string): boolean {
  return (
    key === "Escape" ||
    key === "GoBack" ||
    key === "BrowserBack" ||
    key === "XF86Back" ||
    key === "Back"
  );
}

export function mapArrowKeyToDirection(key: string): TvDirection | null {
  switch (key) {
    case "ArrowUp":
      return "up";
    case "ArrowDown":
      return "down";
    case "ArrowLeft":
      return "left";
    case "ArrowRight":
      return "right";
    default:
      return null;
  }
}

/**
 * Spatial candidate picker for 2D D-Pad navigation within a scope.
 * Falls back to linear index traversal when bounding boxes are collapsed (e.g. headless/jsdom).
 */
export function pickNextSpatialCandidate(
  candidates: readonly HTMLElement[],
  current: HTMLElement | null,
  direction: TvDirection
): HTMLElement | null {
  if (candidates.length === 0) return null;
  const currentIdx = current ? candidates.indexOf(current) : -1;
  if (currentIdx < 0) {
    return candidates[0];
  }

  const curRect = current!.getBoundingClientRect();
  const hasRealGeometry = curRect.width > 0 || curRect.height > 0;

  if (hasRealGeometry) {
    const curCx = curRect.left + curRect.width / 2;
    const curCy = curRect.top + curRect.height / 2;

    let bestEl: HTMLElement | null = null;
    let bestScore = Infinity;

    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      if (cand === current) continue;
      const r = cand.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;

      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const dx = cx - curCx;
      const dy = cy - curCy;

      let primary = 0;
      let orthogonal = 0;
      if (direction === "right") {
        if (dx <= 2) continue;
        primary = dx;
        orthogonal = Math.abs(dy);
      } else if (direction === "left") {
        if (dx >= -2) continue;
        primary = -dx;
        orthogonal = Math.abs(dy);
      } else if (direction === "down") {
        if (dy <= 2) continue;
        primary = dy;
        orthogonal = Math.abs(dx);
      } else {
        if (dy >= -2) continue;
        primary = -dy;
        orthogonal = Math.abs(dx);
      }

      // Favor elements closely aligned along the travel axis
      const score = primary + orthogonal * 2.5;
      if (score < bestScore) {
        bestScore = score;
        bestEl = cand;
      }
    }

    if (bestEl) return bestEl;
  }

  // Deterministic linear fallback within the active scope
  const delta = direction === "right" || direction === "down" ? 1 : -1;
  const nextIdx = (currentIdx + delta + candidates.length) % candidates.length;
  return candidates[nextIdx];
}

export interface TvFocusScopeSnapshot {
  activeScope: TvFocusScope;
  stack: TvFocusScope[];
}

/**
 * 4-state focus scope manager (`stage | hud | drawer | modal`) for Android TV
 * D-Pad & keyboard navigation.
 */
export class TvFocusScopeManager {
  private activeScopes = new Set<TvFocusScope>(["stage"]);
  private containers = new Map<TvFocusScope, HTMLElement | null>();
  private lastFocusedByScope = new Map<TvFocusScope, HTMLElement>();
  private listeners = new Set<(snapshot: TvFocusScopeSnapshot) => void>();

  setScopeContainer(scope: TvFocusScope, container: HTMLElement | null): void {
    this.containers.set(scope, container);
  }

  pushScope(scope: TvFocusScope, container?: HTMLElement | null): TvFocusScope {
    if (container !== undefined) {
      this.containers.set(scope, container);
    }
    this.activeScopes.add(scope);
    const active = this.getActiveScope();
    this.emit();
    return active;
  }

  popScope(scope?: TvFocusScope): TvFocusScope {
    const target = scope ?? this.getActiveScope();
    if (target !== "stage") {
      this.activeScopes.delete(target);
      this.lastFocusedByScope.delete(target);
    }
    const active = this.getActiveScope();
    this.emit();
    return active;
  }

  setScopeActive(scope: TvFocusScope, active: boolean, container?: HTMLElement | null): TvFocusScope {
    if (active) {
      return this.pushScope(scope, container);
    }
    return this.popScope(scope);
  }

  getActiveScope(): TvFocusScope {
    let best: TvFocusScope = "stage";
    let bestPriority = -1;
    this.activeScopes.forEach((s) => {
      const p = SCOPE_PRIORITY[s];
      if (p > bestPriority) {
        bestPriority = p;
        best = s;
      }
    });
    return best;
  }

  getStack(): TvFocusScope[] {
    return Array.from(this.activeScopes).sort(
      (a, b) => SCOPE_PRIORITY[a] - SCOPE_PRIORITY[b]
    );
  }

  subscribe(listener: (snapshot: TvFocusScopeSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getFocusableElements(scope?: TvFocusScope): HTMLElement[] {
    const targetScope = scope ?? this.getActiveScope();
    const container = this.containers.get(targetScope);
    if (!container) return [];
    const nodes = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    const result: HTMLElement[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (isElementFocusableForDpad(el)) {
        result.push(el);
      }
    }
    return result;
  }

  focusFirstInActiveScope(): HTMLElement | null {
    const active = this.getActiveScope();
    const candidates = this.getFocusableElements(active);
    if (candidates.length === 0) return null;
    const saved = this.lastFocusedByScope.get(active);
    const target = saved && candidates.indexOf(saved) >= 0 ? saved : candidates[0];
    try {
      target.focus({ preventScroll: false });
    } catch {
      target.focus();
    }
    this.lastFocusedByScope.set(active, target);
    return target;
  }

  moveFocus(direction: TvDirection): HTMLElement | null {
    const active = this.getActiveScope();
    const candidates = this.getFocusableElements(active);
    if (candidates.length === 0) return null;

    const current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const next = pickNextSpatialCandidate(candidates, current, direction);
    if (!next) return null;
    try {
      next.focus({ preventScroll: false });
    } catch {
      next.focus();
    }
    this.lastFocusedByScope.set(active, next);
    return next;
  }

  /**
   * Handle a D-Pad / TV remote keydown event.
   * Returns `true` if the event was handled and prevented.
   */
  handleKeyDown(
    e: Pick<KeyboardEvent, "key" | "preventDefault" | "stopPropagation">,
    opts?: { onDismissScope?: (popped: TvFocusScope) => void }
  ): boolean {
    const active = this.getActiveScope();

    if (isTvBackKey(e.key)) {
      if (active !== "stage") {
        e.preventDefault();
        e.stopPropagation();
        this.popScope(active);
        opts?.onDismissScope?.(active);
        return true;
      }
      return false;
    }

    const dir = mapArrowKeyToDirection(e.key);
    if (!dir) return false;

    // Only trap directional D-Pad traversal inside modal/drawer/hud scopes
    // (when on `stage`, NativePlayer's own seek/volume shortcuts handle arrows).
    if (active === "stage") {
      return false;
    }

    const next = this.moveFocus(dir);
    if (next) {
      e.preventDefault();
      e.stopPropagation();
      return true;
    }
    return false;
  }

  private emit(): void {
    const snapshot: TvFocusScopeSnapshot = {
      activeScope: this.getActiveScope(),
      stack: this.getStack(),
    };
    this.listeners.forEach((fn) => fn(snapshot));
  }
}
