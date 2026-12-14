// A live-backdrop lens, not a blurred screenshot or a noise/displacement trick.
// The field follows the normal of a rounded rectangle. Its flat centre leaves
// text underneath undistorted; a convex squircle bezel bends pixels at the rim.
// References and browser limitations: docs/liquid-glass.md.

const NS = "http://www.w3.org/2000/svg";
const SELECTOR = ".glass, .glass-soft, .glass-strong, .card-light, .card-light-soft, .material-panel";
const MAX_FILTERS = 64;

interface LensMap {
  url: string;
  width: number;
  height: number;
  scale: number;
}

const mapCache = new Map<string, LensMap>();

export function supportsBackdropRefraction(): boolean {
  // CSS.supports alone is insufficient: Gecko can parse an SVG backdrop filter
  // without rendering it. Explicitly keep the tested CSS material in WebKit/Gecko.
  return typeof window !== "undefined"
    && /Chrome|Chromium|Edg\//.test(navigator.userAgent)
    && !/Firefox|OPiOS|CriOS|EdgiOS/.test(navigator.userAgent)
    && CSS.supports("backdrop-filter", 'url("#liquid-support-test")');
}

function makeLensMap(width: number, height: number, radius: number): LensMap | null {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const r = Math.min(radius, w / 2, h / 2);
  const key = `${w}:${h}:${Math.round(r)}`;
  const hit = mapCache.get(key);
  if (hit) return hit;

  // Geometry is only rasterised on size changes, never on pointer movement.
  // Bound map work for wide bars; SVG scales the texture back to CSS pixels.
  const ratio = Math.min(1, 1000 / w, 650 / h);
  const cw = Math.max(1, Math.round(w * ratio));
  const ch = Math.max(1, Math.round(h * ratio));
  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const image = ctx.createImageData(cw, ch);
  const bezel = Math.min(18, Math.max(5, Math.min(w, h) * 0.22));
  const magnitude = Math.min(16, Math.max(5, bezel * 0.82));
  // Content cards have a much larger neutral interior than navigation pills.
  // Fill it natively, then skip the expensive Snell calculation there. Reading
  // the four-byte value on this machine also avoids an endianness assumption.
  const neutral = new Uint8ClampedArray([128, 128, 128, 255]);
  new Uint32Array(image.data.buffer).fill(new Uint32Array(neutral.buffer)[0]);
  const core = Math.max(r, bezel);

  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const px = (x + 0.5) / ratio - w / 2;
      const py = (y + 0.5) / ratio - h / 2;
      if (Math.abs(px) <= w / 2 - core && Math.abs(py) <= h / 2 - core) continue;
      const qx = Math.abs(px) - (w / 2 - r);
      const qy = Math.abs(py) - (h / 2 - r);
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const length = Math.hypot(ox, oy);
      const sdf = length + Math.min(Math.max(qx, qy), 0) - r;
      const distance = Math.max(0, -sdf);
      let nx = 0;
      let ny = 0;
      if (length > 0.0001) {
        nx = (ox / length) * Math.sign(px);
        ny = (oy / length) * Math.sign(py);
      } else if (qx > qy) nx = Math.sign(px);
      else ny = Math.sign(py);

      // Convex squircle thickness profile and Snell's law (air -> n=1.5).
      // Only a thin bezel refracts; a smooth taper prevents a visible inner seam.
      const t = Math.min(1, distance / bezel);
      const u = 1 - Math.max(0.001, t);
      const slope = Math.pow(u, 3) / Math.pow(Math.max(0.001, 1 - Math.pow(u, 4)), 0.75);
      const incidence = Math.atan(slope);
      const refracted = Math.asin(Math.sin(incidence) / 1.5);
      const bend = sdf <= 0 && t < 1
        ? Math.sin(incidence - refracted) * (1 - t * t) : 0;
      const i = (y * cw + x) * 4;
      image.data[i] = Math.round(128 - nx * bend * 127);
      image.data[i + 1] = Math.round(128 - ny * bend * 127);
      image.data[i + 2] = 128;
      image.data[i + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  const result = { url: canvas.toDataURL(), width: w, height: h, scale: magnitude * 2 };
  if (mapCache.size >= 100) mapCache.delete(mapCache.keys().next().value!);
  mapCache.set(key, result);
  return result;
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
  const elements = new Map<HTMLElement, { filter: SVGElement | null; size: string }>();
  const visible = new Set<HTMLElement>();
  let nextId = 0;
  const pendingLayouts = new Set<HTMLElement>();
  let layoutFrame = 0;
  let pointerFrame = 0;
  let pointerX = 0;
  let pointerY = 0;
  let active: HTMLElement | null = null;
  let pressed: HTMLElement | null = null;

  const paintLens = (element: HTMLElement) => {
    const entry = elements.get(element);
    if (!entry || !visible.has(element) || !refractive || reducedTransparency.matches) return;
    if (!entry.filter && defs.childElementCount >= MAX_FILTERS) return;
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
    const size = `${width}:${height}:${Math.round(radius)}`;
    if (entry.size === size && entry.filter) return;
    const map = makeLensMap(width, height, radius);
    if (!map) return;
    const id = entry.filter?.id ?? `otaku-liquid-lens-${++nextId}`;
    const filter = svgElement("filter", {
      id, x: 0, y: 0, width: map.width, height: map.height,
      filterUnits: "userSpaceOnUse", primitiveUnits: "userSpaceOnUse",
      "color-interpolation-filters": "sRGB",
    });
    filter.append(
      svgElement("feImage", {
        href: map.url, x: 0, y: 0, width: map.width, height: map.height,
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

  const resizeObserver = new ResizeObserver((entries) => {
    // Accumulate batches: cancelling a frame must not drop another element's
    // pending geometry when multiple observers report during the same layout.
    entries.forEach((entry) => pendingLayouts.add(entry.target as HTMLElement));
    if (layoutFrame) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      const changed = [...pendingLayouts];
      pendingLayouts.clear();
      changed.forEach(paintLens);
    });
  });

  const intersectionObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const element = entry.target as HTMLElement;
      if (entry.isIntersecting) {
        visible.add(element);
        paintLens(element);
      } else {
        visible.delete(element);
        const item = elements.get(element);
        // Reclaim the GPU budget rather than retaining off-screen SVG filters.
        item?.filter?.remove();
        if (item) { item.filter = null; item.size = ""; }
        element.style.removeProperty("--liquid-filter");
        delete element.dataset.liquidLens;
      }
    }
  }, { rootMargin: "80px" });

  const hasOwnMaterial = (element: HTMLElement) =>
    !element.parentElement?.closest(SELECTOR) || element.classList.contains("liquid-popover");

  const sync = () => {
    for (const [element, entry] of elements) {
      if (!element.isConnected || !element.matches(SELECTOR) || !hasOwnMaterial(element)) {
        resizeObserver.unobserve(element);
        intersectionObserver.unobserve(element);
        visible.delete(element);
        entry.filter?.remove();
        element.style.removeProperty("--liquid-filter");
        delete element.dataset.liquidLens;
        elements.delete(element);
      }
    }
    document.querySelectorAll<HTMLElement>(SELECTOR).forEach((element) => {
      // Thin overlays inside a single glass group share the parent's material.
      if (!hasOwnMaterial(element)) return;
      if (elements.has(element)) return;
      elements.set(element, { filter: null, size: "" });
      resizeObserver.observe(element);
      intersectionObserver.observe(element);
    });
  };
  const mutationObserver = new MutationObserver(sync);
  mutationObserver.observe(document.getElementById("root") ?? document.body, {
    subtree: true, childList: true, attributes: true, attributeFilter: ["class"],
  });
  sync();

  const clearActive = () => {
    active?.style.removeProperty("--glass-pointer-x");
    active?.style.removeProperty("--glass-pointer-y");
    active?.removeAttribute("data-glass-hover");
    active = null;
  };
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch" || reducedMotion.matches) return;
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
  const onPreferencesChange = () => visible.forEach(paintLens);
  document.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("pointerdown", onPointerDown, { passive: true });
  document.addEventListener("pointerup", onPointerUp, { passive: true });
  document.addEventListener("pointercancel", onPointerUp, { passive: true });
  document.addEventListener("pointerleave", clearActive);
  reducedTransparency.addEventListener("change", onPreferencesChange);

  return () => {
    mutationObserver.disconnect();
    resizeObserver.disconnect();
    intersectionObserver.disconnect();
    cancelAnimationFrame(layoutFrame);
    cancelAnimationFrame(pointerFrame);
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerdown", onPointerDown);
    document.removeEventListener("pointerup", onPointerUp);
    document.removeEventListener("pointercancel", onPointerUp);
    document.removeEventListener("pointerleave", clearActive);
    reducedTransparency.removeEventListener("change", onPreferencesChange);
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
