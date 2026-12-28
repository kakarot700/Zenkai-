// A live-backdrop lens, not a blurred screenshot or a noise/displacement trick.
// The field follows the normal of a rounded rectangle. Its flat centre leaves
// text underneath undistorted; a convex squircle bezel bends pixels at the rim.
// References and browser limitations: docs/liquid-glass.md.

import { subscribeMediaQuery } from "@/lib/browserCompat";
import { computeLensMapDimensions, fillLensMapPixels } from "@/lib/lensMapMath";

const NS = "http://www.w3.org/2000/svg";
const SELECTOR = ".glass, .glass-soft, .glass-strong, .card-light, .card-light-soft, .material-panel";
export const PRIORITY_SELECTOR =
  ".liquid-brand, .liquid-navigation .liquid-segmented, .liquid-toolbar, .liquid-mobile-dock, .liquid-popover, .liquid-sheet, .liquid-composer, .liquid-watch-nav";
export const MAX_FILTERS_DESKTOP = 8;
export const MAX_FILTERS_TOUCH = 4;
const MAX_PAINTS_PER_FRAME = 3;
const SCROLL_SETTLE_MS = 120;

export interface LensMap {
  url: string;
  width: number;
  height: number;
  scale: number;
  isBlobUrl?: boolean;
}

const mapCache = new Map<string, LensMap>();
const inflightMaps = new Map<string, Promise<LensMap | null>>();

interface WorkerPending {
  resolve: (map: LensMap | null) => void;
}

let lensWorker: Worker | null = null;
let lensWorkerFailed = false;
let workerReqId = 0;
const workerPending = new Map<number, WorkerPending>();

function supportsLensWorker(): boolean {
  return (
    !lensWorkerFailed &&
    typeof window !== "undefined" &&
    typeof Worker !== "undefined" &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof OffscreenCanvas.prototype.convertToBlob === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  );
}

function getLensWorker(): Worker | null {
  if (!supportsLensWorker()) return null;
  if (lensWorker) return lensWorker;
  try {
    const worker = new Worker(new URL("./lensMapWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (
      event: MessageEvent<{
        id: number;
        ok: boolean;
        blob?: Blob;
        width?: number;
        height?: number;
        scale?: number;
      }>
    ) => {
      const { id, ok, blob, width, height, scale } = event.data;
      const pending = workerPending.get(id);
      if (!pending) return;
      workerPending.delete(id);
      if (ok && blob && width && height && typeof scale === "number") {
        pending.resolve({
          url: URL.createObjectURL(blob),
          width,
          height,
          scale,
          isBlobUrl: true,
        });
      } else {
        pending.resolve(null);
      }
    };
    worker.onerror = () => {
      lensWorkerFailed = true;
      for (const [, pending] of workerPending) pending.resolve(null);
      workerPending.clear();
      try {
        worker.terminate();
      } catch {
        // ignore termination error
      }
      lensWorker = null;
    };
    lensWorker = worker;
    return worker;
  } catch {
    lensWorkerFailed = true;
    return null;
  }
}

function cacheLensMap(key: string, result: LensMap): LensMap {
  if (mapCache.size >= 120) {
    const oldestKey = mapCache.keys().next().value;
    if (oldestKey !== undefined) {
      const evicted = mapCache.get(oldestKey);
      if (evicted?.isBlobUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(evicted.url);
      }
      mapCache.delete(oldestKey);
    }
  }
  mapCache.set(key, result);
  return result;
}

function scheduleIdleTask(fn: () => void): void {
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(fn, { timeout: 120 });
  } else {
    setTimeout(fn, 0);
  }
}

function generateLensMapFallback(width: number, height: number, radius: number): Promise<LensMap | null> {
  return new Promise((resolve) => {
    scheduleIdleTask(() => {
      if (typeof document === "undefined") {
        resolve(null);
        return;
      }
      // Downscaled 96x64 fallback keeps Chrome 64+ WebView main-thread work < 2ms.
      const dims = computeLensMapDimensions(width, height, radius, 96, 64);
      const canvas = document.createElement("canvas");
      canvas.width = dims.cw;
      canvas.height = dims.ch;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(null);
        return;
      }
      const image = ctx.createImageData(dims.cw, dims.ch);
      fillLensMapPixels(image.data, dims);
      ctx.putImageData(image, 0, 0);
      resolve({ url: canvas.toDataURL(), width: dims.w, height: dims.h, scale: dims.scale });
    });
  });
}

export function generateLensMapAsync(width: number, height: number, radius: number): Promise<LensMap | null> {
  const dims = computeLensMapDimensions(width, height, radius, 192, 128);
  const hit = mapCache.get(dims.key);
  if (hit) return Promise.resolve(hit);
  const pending = inflightMaps.get(dims.key);
  if (pending) return pending;

  const task = (async (): Promise<LensMap | null> => {
    const worker = getLensWorker();
    let result: LensMap | null = null;
    if (worker) {
      result = await new Promise<LensMap | null>((resolve) => {
        const id = ++workerReqId;
        workerPending.set(id, { resolve });
        try {
          worker.postMessage({ id, width, height, radius });
        } catch {
          workerPending.delete(id);
          resolve(null);
        }
      });
    }
    if (!result) {
      result = await generateLensMapFallback(width, height, radius);
    }
    if (!result) return null;
    return cacheLensMap(dims.key, result);
  })();

  inflightMaps.set(dims.key, task);
  task.finally(() => {
    if (inflightMaps.get(dims.key) === task) {
      inflightMaps.delete(dims.key);
    }
  });
  return task;
}

export function supportsBackdropRefraction(): boolean {
  // CSS.supports alone is insufficient: Gecko can parse an SVG backdrop filter
  // without rendering it. Explicitly keep the tested CSS material in WebKit/Gecko.
  return typeof window !== "undefined"
    && /Chrome|Chromium|Edg\//.test(navigator.userAgent)
    && !/Firefox|OPiOS|CriOS|EdgiOS/.test(navigator.userAgent)
    && CSS.supports("backdrop-filter", 'url("#liquid-support-test")');
}

function svgElement(name: string, attributes: Record<string, string | number>) {
  const node = document.createElementNS(NS, name);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}

/** Attach one optical layer to every existing material call site, including
 * route changes and transient overlays. All observers/listeners are reversible.
 * Text and hit targets are never filtered. No perpetual animation loop. */
export function mountLiquidOptics(defs: SVGDefsElement): () => void {
  const refractive = supportsBackdropRefraction();
  document.documentElement.dataset.glassEngine = refractive ? "refractive" : "layered";
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const reducedTransparency = window.matchMedia("(prefers-reduced-transparency: reduce)");
  const coarsePointer = window.matchMedia("(pointer: coarse)");
  const maxFilters = () => (coarsePointer.matches ? MAX_FILTERS_TOUCH : MAX_FILTERS_DESKTOP);

  const elements = new Map<HTMLElement, { filter: SVGElement | null; size: string }>();
  const visible = new Set<HTMLElement>();
  let nextId = 0;
  const pendingLayouts = new Set<HTMLElement>();
  let layoutFrame = 0;
  let syncFrame = 0;
  let pointerFrame = 0;
  let scrollTimer = 0;
  let scrolling = false;
  let pointerX = 0;
  let pointerY = 0;
  let active: HTMLElement | null = null;
  let pressed: HTMLElement | null = null;

  const applyLensMap = (element: HTMLElement, width: number, height: number, size: string, map: LensMap) => {
    const entry = elements.get(element);
    if (!entry || !visible.has(element) || !element.isConnected) return;
    if (document.documentElement.dataset.glassOptics === "off") return;
    if (!entry.filter && defs.childElementCount >= maxFilters()) return;
    const id = entry.filter?.id ?? `otaku-liquid-lens-${++nextId}`;
    const filter = svgElement("filter", {
      id, x: 0, y: 0, width, height,
      filterUnits: "userSpaceOnUse", primitiveUnits: "userSpaceOnUse",
      "color-interpolation-filters": "sRGB",
    });
    filter.append(
      svgElement("feImage", {
        href: map.url, x: 0, y: 0, width, height,
        preserveAspectRatio: "none", result: "lens-map",
      }),
      svgElement("feDisplacementMap", {
        in: "SourceGraphic", in2: "lens-map", scale: map.scale,
        xChannelSelector: "R", yChannelSelector: "G", result: "refracted",
      }),
    );
    // Explicitly output only the refracted source, never the coloured map.
    const merge = svgElement("feMerge", {});
    merge.append(svgElement("feMergeNode", { in: "refracted" }));
    filter.append(merge);
    if (entry.filter) entry.filter.replaceWith(filter);
    else defs.append(filter);
    entry.filter = filter;
    entry.size = size;
    element.style.setProperty("--liquid-filter", `url("#${id}")`);
    element.dataset.liquidLens = "ready";
  };

  const paintLens = (element: HTMLElement) => {
    const entry = elements.get(element);
    if (!entry || !visible.has(element) || !refractive || reducedTransparency.matches) return;
    if (document.documentElement.dataset.glassOptics === "off") return;
    if (!element.matches(PRIORITY_SELECTOR)) return;
    if (!entry.filter && defs.childElementCount >= maxFilters()) return;
    // Filters are in local CSS coordinates. A materializing/pressed element
    // has a transformed client rect; using that rect would permanently crop
    // its filter when the animation finishes without a layout resize.
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    if (width < 3 || height < 3) return;
    const style = getComputedStyle(element);
    // Percent radii mean capsules, not a radius of 50 CSS pixels.
    const radiusText = style.borderTopLeftRadius;
    const radius = radiusText.includes("%")
      ? Math.min(width, height) * parseFloat(radiusText) / 100
      : parseFloat(radiusText) || 24;
    const size = `${Math.round(width / 8) * 8}:${Math.round(height / 8) * 8}:${Math.round(radius / 2) * 2}`;
    if (entry.size === size && entry.filter) return;
    const cached = mapCache.get(size);
    if (cached) {
      applyLensMap(element, width, height, size, cached);
      return;
    }
    void generateLensMapAsync(width, height, radius).then((map) => {
      if (!map) return;
      applyLensMap(element, width, height, size, map);
    });
  };

  const schedulePaintFlush = () => {
    if (layoutFrame || scrolling) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      if (scrolling || pendingLayouts.size === 0) return;
      // Prioritize floating navigation/composer/popovers first, then budget
      // remaining card lenses across frames so scrolling never stutters.
      const queued = [...pendingLayouts];
      queued.sort((a, b) => Number(b.matches(PRIORITY_SELECTOR)) - Number(a.matches(PRIORITY_SELECTOR)));
      let budget = MAX_PAINTS_PER_FRAME;
      for (const el of queued) {
        pendingLayouts.delete(el);
        paintLens(el);
        budget -= 1;
        if (budget <= 0) break;
      }
      if (pendingLayouts.size > 0) {
        schedulePaintFlush();
      }
    });
  };

  const enqueuePaint = (element: HTMLElement) => {
    pendingLayouts.add(element);
    schedulePaintFlush();
  };

  const resizeObserver =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver((entries) => {
          entries.forEach((entry) => pendingLayouts.add(entry.target as HTMLElement));
          schedulePaintFlush();
        })
      : null;

  const intersectionObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const element = entry.target as HTMLElement;
      if (entry.isIntersecting) {
        visible.add(element);
        enqueuePaint(element);
      } else {
        visible.delete(element);
        pendingLayouts.delete(element);
        const item = elements.get(element);
        // Reclaim the GPU budget rather than retaining off-screen SVG filters.
        item?.filter?.remove();
        if (item) { item.filter = null; item.size = ""; }
        element.style.removeProperty("--liquid-filter");
        delete element.dataset.liquidLens;
      }
    }
  }, { rootMargin: "60px" });

  const hasOwnMaterial = (element: HTMLElement) =>
    !element.parentElement?.closest(SELECTOR) || element.classList.contains("liquid-popover");

  const isChromeSurface = (element: HTMLElement) =>
    element.matches(SELECTOR) && element.matches(PRIORITY_SELECTOR) && hasOwnMaterial(element);

  const runSync = () => {
    syncFrame = 0;
    for (const [element, entry] of elements) {
      if (!element.isConnected || !isChromeSurface(element)) {
        resizeObserver?.unobserve(element);
        intersectionObserver.unobserve(element);
        visible.delete(element);
        pendingLayouts.delete(element);
        entry.filter?.remove();
        element.style.removeProperty("--liquid-filter");
        delete element.dataset.liquidLens;
        elements.delete(element);
      }
    }
    document.querySelectorAll<HTMLElement>(PRIORITY_SELECTOR).forEach((element) => {
      // Only floating navigation chrome receives live SVG bezel refraction.
      if (!isChromeSurface(element)) return;
      if (elements.has(element)) return;
      elements.set(element, { filter: null, size: "" });
      resizeObserver?.observe(element);
      intersectionObserver.observe(element);
    });
  };

  const scheduleSync = () => {
    if (syncFrame) return;
    syncFrame = requestAnimationFrame(runSync);
  };

  const nodeTouchesChrome = (node: Node): boolean => {
    if (!(node instanceof HTMLElement)) return false;
    return (
      elements.has(node) ||
      node.matches(PRIORITY_SELECTOR) ||
      node.querySelector(PRIORITY_SELECTOR) !== null
    );
  };

  const mutationObserver = new MutationObserver((records) => {
    // Only rescan when added/removed nodes or class changes touch
    // floating navigation chrome — ignore unrelated DOM/image churn during scroll.
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (record.type === "childList") {
        for (let j = 0; j < record.addedNodes.length; j += 1) {
          if (nodeTouchesChrome(record.addedNodes[j])) {
            scheduleSync();
            return;
          }
        }
        for (let j = 0; j < record.removedNodes.length; j += 1) {
          if (nodeTouchesChrome(record.removedNodes[j])) {
            scheduleSync();
            return;
          }
        }
      } else if (record.type === "attributes" && record.target instanceof HTMLElement) {
        if (elements.has(record.target) || record.target.matches(PRIORITY_SELECTOR)) {
          scheduleSync();
          return;
        }
      }
    }
  });
  mutationObserver.observe(document.getElementById("root") ?? document.body, {
    subtree: true, childList: true, attributes: true, attributeFilter: ["class"],
  });
  runSync();

  const onScroll = () => {
    if (!scrolling) {
      scrolling = true;
      document.documentElement.dataset.glassScrolling = "on";
    }
    if (scrollTimer) window.clearTimeout(scrollTimer);
    scrollTimer = window.setTimeout(() => {
      scrollTimer = 0;
      scrolling = false;
      delete document.documentElement.dataset.glassScrolling;
      if (pendingLayouts.size > 0) schedulePaintFlush();
    }, SCROLL_SETTLE_MS);
  };

  const clearActive = () => {
    active?.style.removeProperty("--glass-pointer-x");
    active?.style.removeProperty("--glass-pointer-y");
    active?.removeAttribute("data-glass-hover");
    active = null;
  };
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch" || reducedMotion.matches || scrolling) return;
    const element = (event.target as Element).closest<HTMLElement>(SELECTOR);
    if (element !== active) { clearActive(); active = element; }
    if (!active) return;
    pointerX = event.clientX;
    pointerY = event.clientY;
    if (pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      if (!active) return;
      const rect = active.getBoundingClientRect();
      active.style.setProperty("--glass-pointer-x", `${pointerX - rect.left}px`);
      active.style.setProperty("--glass-pointer-y", `${pointerY - rect.top}px`);
      active.setAttribute("data-glass-hover", "true");
    });
  };
  const onPointerDown = (event: PointerEvent) => {
    const target = event.target as Element;
    // A group may contain an input; typing must not make the entire bar scale.
    if (target.closest("input, textarea, [role='slider']")) return;
    pressed = target.closest<HTMLElement>(`${SELECTOR}`);
    if (pressed && (pressed.matches("button, a") || pressed.classList.contains("liquid-segmented"))) {
      pressed.dataset.glassPressed = "true";
    }
  };
  const onPointerUp = () => {
    pressed?.removeAttribute("data-glass-pressed");
    pressed = null;
  };
  const onPreferencesChange = () => visible.forEach(enqueuePaint);
  window.addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("pointerdown", onPointerDown, { passive: true });
  document.addEventListener("pointerup", onPointerUp, { passive: true });
  document.addEventListener("pointercancel", onPointerUp, { passive: true });
  document.addEventListener("pointerleave", clearActive);
  const unsubscribeReducedTransparency = subscribeMediaQuery(
    reducedTransparency,
    onPreferencesChange
  );

  return () => {
    mutationObserver.disconnect();
    resizeObserver?.disconnect();
    intersectionObserver.disconnect();
    cancelAnimationFrame(layoutFrame);
    cancelAnimationFrame(syncFrame);
    cancelAnimationFrame(pointerFrame);
    if (scrollTimer) window.clearTimeout(scrollTimer);
    delete document.documentElement.dataset.glassScrolling;
    window.removeEventListener("scroll", onScroll);
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerdown", onPointerDown);
    document.removeEventListener("pointerup", onPointerUp);
    document.removeEventListener("pointercancel", onPointerUp);
    document.removeEventListener("pointerleave", clearActive);
    unsubscribeReducedTransparency();
    clearActive();
    onPointerUp();
    for (const [element, entry] of elements) {
      entry.filter?.remove();
      element.style.removeProperty("--liquid-filter");
      delete element.dataset.liquidLens;
    }
    elements.clear();
    visible.clear();
    pendingLayouts.clear();
  };
}
