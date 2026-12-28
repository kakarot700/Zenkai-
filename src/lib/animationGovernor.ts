// ─────────────────────────────────────────────────────────────
//  Off-Screen & Hidden-Tab CSS Animation Governor
//
//  Pauses infinite cosmetic CSS keyframe animations (shimmers,
//  carousel floaters, logo caustics/sheens) whenever elements
//  scroll out of the viewport or the document tab is hidden.
//  Uses incremental MutationObserver inspection (addedNodes /
//  removedNodes) so scroll/image churn never scans the full DOM.
// ─────────────────────────────────────────────────────────────

export const GOVERNED_ANIMATION_SELECTOR =
  ".shimmer, .shimmer-dark, .carousel__floater, .zenkai-logo__caustic, .zenkai-logo__sheen-layer";

function forEachMatchingElement(node: Node, visitor: (el: HTMLElement) => void): void {
  if (!(node instanceof HTMLElement)) return;
  if (node.matches(GOVERNED_ANIMATION_SELECTOR)) {
    visitor(node);
  }
  const descendants = node.querySelectorAll<HTMLElement>(GOVERNED_ANIMATION_SELECTOR);
  for (let i = 0; i < descendants.length; i += 1) {
    visitor(descendants[i]);
  }
}

export function mountAnimationGovernor(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  const root = document.documentElement;
  const syncVisibility = () => {
    root.dataset.pageHidden = document.hidden ? "true" : "false";
  };
  syncVisibility();
  document.addEventListener("visibilitychange", syncVisibility);

  if (typeof IntersectionObserver === "undefined") {
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      delete root.dataset.pageHidden;
    };
  }

  const observed = new Set<HTMLElement>();
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        if (entry.isIntersecting) {
          el.removeAttribute("data-anim-paused");
        } else {
          el.setAttribute("data-anim-paused", "true");
        }
      }
    },
    { rootMargin: "40px" }
  );

  const observeElement = (el: HTMLElement) => {
    if (observed.has(el)) return;
    observed.add(el);
    io.observe(el);
  };

  const unobserveElement = (el: HTMLElement) => {
    if (!observed.has(el)) return;
    io.unobserve(el);
    el.removeAttribute("data-anim-paused");
    observed.delete(el);
  };

  const pendingAdd = new Set<Node>();
  const pendingRemove = new Set<Node>();

  const flushPending = () => {
    if (pendingRemove.size > 0) {
      pendingRemove.forEach((node) => {
        forEachMatchingElement(node, (el) => {
          if (!el.isConnected) {
            unobserveElement(el);
          }
        });
      });
      pendingRemove.clear();
    }
    if (pendingAdd.size > 0) {
      pendingAdd.forEach((node) => {
        forEachMatchingElement(node, (el) => {
          if (el.isConnected) {
            observeElement(el);
          }
        });
      });
      pendingAdd.clear();
    }
  };

  // Initial pass once at mount
  const initialNodes = document.querySelectorAll<HTMLElement>(GOVERNED_ANIMATION_SELECTOR);
  for (let i = 0; i < initialNodes.length; i += 1) {
    observeElement(initialNodes[i]);
  }

  const mo =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          let dirty = false;
          for (let i = 0; i < records.length; i += 1) {
            const record = records[i];
            if (record.type !== "childList") continue;
            for (let j = 0; j < record.addedNodes.length; j += 1) {
              const node = record.addedNodes[j];
              if (node instanceof HTMLElement) {
                pendingAdd.add(node);
                dirty = true;
              }
            }
            for (let j = 0; j < record.removedNodes.length; j += 1) {
              const node = record.removedNodes[j];
              if (node instanceof HTMLElement) {
                pendingRemove.add(node);
                dirty = true;
              }
            }
          }
          if (dirty) flushPending();
        })
      : null;

  mo?.observe(document.body, {
    subtree: true,
    childList: true,
  });

  return () => {
    document.removeEventListener("visibilitychange", syncVisibility);
    delete root.dataset.pageHidden;
    pendingAdd.clear();
    pendingRemove.clear();
    mo?.disconnect();
    io.disconnect();
    for (const el of observed) {
      el.removeAttribute("data-anim-paused");
    }
    observed.clear();
  };
}
