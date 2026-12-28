// ─────────────────────────────────────────────────────────────
//  1/4-Res Pre-Blurred Wallpaper "Glass Window" Baker & Mounter
//
//  Replaces per-card live backdrop-filter on scrolling cards
//  (Home, Browse, MyList, AnimeDetail, Settings, etc.) with a
//  single shared 1/4-res pre-blurred PNG Blob URL (~98×211, ~82 KB)
//  baked once per wallpaper / viewport / custom-photo change:
//    - 16px edge-clamp padding (prevents dark edge bleed)
//    - 3-pass clamped box blur matching Skia's Gaussian radius
//    - Fused Float32 W3C saturate(1.35) * brightness(0.72) matrix
//    - Chrome 115+ compositor scroll sync via animation-timeline: scroll(root y)
//    - Chrome 55-114 fallback via clip-path + position: fixed (contain: style)
//      or IntersectionObserver + scrollHub direct transform fallback
// ─────────────────────────────────────────────────────────────

import type { GlassWallpaper } from "./glassPreferences";
import { subscribeScroll } from "./scrollHub";

export interface BakeWallpaperOptions {
  wallpaper: GlassWallpaper;
  viewportWidth: number;
  viewportHeight: number;
  blurPx: number;
  customPhotoUrl?: string | null;
  customPhotoDim?: number;
  tideAssetUrl?: string | null;
}

export interface BakedWallpaperResult {
  url: string;
  width: number;
  height: number;
  isBlobUrl: boolean;
}

const EDGE_PAD = 16;
const SATURATE = 1.35;
const BRIGHTNESS = 0.72;

// W3C Filter Effects 1.0 saturate(s) matrix multiplied by brightness(b)
// R' = b * ((0.213 + 0.787*s)*R + (0.715 - 0.715*s)*G + (0.072 - 0.072*s)*B)
// G' = b * ((0.213 - 0.213*s)*R + (0.715 + 0.285*s)*G + (0.072 - 0.072*s)*B)
// B' = b * ((0.213 - 0.213*s)*R + (0.715 - 0.715*s)*G + (0.072 + 0.928*s)*B)
const M00 = BRIGHTNESS * (0.213 + 0.787 * SATURATE);
const M01 = BRIGHTNESS * (0.715 - 0.715 * SATURATE);
const M02 = BRIGHTNESS * (0.072 - 0.072 * SATURATE);
const M10 = BRIGHTNESS * (0.213 - 0.213 * SATURATE);
const M11 = BRIGHTNESS * (0.715 + 0.285 * SATURATE);
const M12 = BRIGHTNESS * (0.072 - 0.072 * SATURATE);
const M20 = BRIGHTNESS * (0.213 - 0.213 * SATURATE);
const M21 = BRIGHTNESS * (0.715 - 0.715 * SATURATE);
const M22 = BRIGHTNESS * (0.072 + 0.928 * SATURATE);

/** Compute 1/4-res dimensions (e.g. 390×844 -> 98×211, desktop capped cleanly). */
export function computeQuarterResDimensions(
  viewportWidth: number,
  viewportHeight: number
): { width: number; height: number } {
  const vw = Math.max(240, Math.min(2560, Math.round(viewportWidth || 390)));
  const vh = Math.max(240, Math.min(2560, Math.round(viewportHeight || 844)));
  const width = Math.max(64, Math.min(360, Math.round(vw / 4)));
  const height = Math.max(64, Math.min(360, Math.round(vh / 4)));
  return { width, height };
}

/**
 * Pure Float32 3-pass separable clamped box blur + fused W3C
 * saturate(1.35) * brightness(0.72) color matrix.
 * Exported for deterministic unit testing.
 */
export function applyClampedBoxBlurAndColorMatrix(
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): Uint8ClampedArray {
  const pw = width + EDGE_PAD * 2;
  const ph = height + EDGE_PAD * 2;
  const total = pw * ph;

  const rA = new Float32Array(total);
  const gA = new Float32Array(total);
  const bA = new Float32Array(total);
  const rB = new Float32Array(total);
  const gB = new Float32Array(total);
  const bB = new Float32Array(total);

  // Copy source with 16px edge-clamp border
  for (let y = 0; y < ph; y += 1) {
    const sy = Math.max(0, Math.min(height - 1, y - EDGE_PAD));
    const dstRow = y * pw;
    const srcRow = sy * width;
    for (let x = 0; x < pw; x += 1) {
      const sx = Math.max(0, Math.min(width - 1, x - EDGE_PAD));
      const si = (srcRow + sx) * 4;
      const di = dstRow + x;
      rA[di] = srcRgba[si];
      gA[di] = srcRgba[si + 1];
      bA[di] = srcRgba[si + 2];
    }
  }

  // Approximate Gaussian sigma with 3 box passes (W3C / Skia sigma match)
  const r = Math.max(1, Math.min(EDGE_PAD, Math.round(radius)));
  const invWindow = 1 / (2 * r + 1);

  for (let pass = 0; pass < 3; pass += 1) {
    // Horizontal pass: A -> B
    for (let y = 0; y < ph; y += 1) {
      const row = y * pw;
      let sumR = rA[row] * (r + 1);
      let sumG = gA[row] * (r + 1);
      let sumB = bA[row] * (r + 1);
      for (let k = 1; k <= r; k += 1) {
        const idx = row + Math.min(pw - 1, k);
        sumR += rA[idx];
        sumG += gA[idx];
        sumB += bA[idx];
      }
      for (let x = 0; x < pw; x += 1) {
        rB[row + x] = sumR * invWindow;
        gB[row + x] = sumG * invWindow;
        bB[row + x] = sumB * invWindow;
        const addIdx = row + Math.min(pw - 1, x + r + 1);
        const subIdx = row + Math.max(0, x - r);
        sumR += rA[addIdx] - rA[subIdx];
        sumG += gA[addIdx] - gA[subIdx];
        sumB += bA[addIdx] - bA[subIdx];
      }
    }

    // Vertical pass: B -> A
    for (let x = 0; x < pw; x += 1) {
      let sumR = rB[x] * (r + 1);
      let sumG = gB[x] * (r + 1);
      let sumB = bB[x] * (r + 1);
      for (let k = 1; k <= r; k += 1) {
        const idx = Math.min(ph - 1, k) * pw + x;
        sumR += rB[idx];
        sumG += gB[idx];
        sumB += bB[idx];
      }
      for (let y = 0; y < ph; y += 1) {
        const outIdx = y * pw + x;
        rA[outIdx] = sumR * invWindow;
        gA[outIdx] = sumG * invWindow;
        bA[outIdx] = sumB * invWindow;
        const addIdx = Math.min(ph - 1, y + r + 1) * pw + x;
        const subIdx = Math.max(0, y - r) * pw + x;
        sumR += rB[addIdx] - rB[subIdx];
        sumG += gB[addIdx] - gB[subIdx];
        sumB += bB[addIdx] - bB[subIdx];
      }
    }
  }

  // Crop back to (width × height) and apply fused saturate(1.35) * brightness(0.72)
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const srcRow = (y + EDGE_PAD) * pw + EDGE_PAD;
    const dstRow = y * width;
    for (let x = 0; x < width; x += 1) {
      const si = srcRow + x;
      const rVal = rA[si];
      const gVal = gA[si];
      const bVal = bA[si];
      const di = (dstRow + x) * 4;
      out[di] = Math.max(0, Math.min(255, Math.round(M00 * rVal + M01 * gVal + M02 * bVal)));
      out[di + 1] = Math.max(0, Math.min(255, Math.round(M10 * rVal + M11 * gVal + M12 * bVal)));
      out[di + 2] = Math.max(0, Math.min(255, Math.round(M20 * rVal + M21 * gVal + M22 * bVal)));
      out[di + 3] = 255;
    }
  }

  return out;
}

function drawLinearGradient(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  angleDeg: number,
  stops: Array<[number, string]>
): void {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  const dx = Math.cos(rad);
  const dy = Math.sin(rad);
  const halfLen = (Math.abs(w * dx) + Math.abs(h * dy)) / 2;
  const cx = w / 2;
  const cy = h / 2;
  const grad = ctx.createLinearGradient(
    cx - dx * halfLen,
    cy - dy * halfLen,
    cx + dx * halfLen,
    cy + dy * halfLen
  );
  for (const [offset, color] of stops) {
    grad.addColorStop(offset, color);
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}

function drawEllipticalRadial(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cxPct: number,
  cyPct: number,
  rxPct: number,
  ryPct: number,
  color: string,
  stopPct: number
): void {
  ctx.save();
  const cx = w * cxPct;
  const cy = h * cyPct;
  const rx = Math.max(1, w * rxPct);
  const ry = Math.max(1, h * ryPct);
  ctx.translate(cx, cy);
  ctx.scale(1, ry / rx);
  const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  grad.addColorStop(0, color);
  grad.addColorStop(stopPct, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = grad;
  ctx.fillRect(-rx * 2, -rx * 2, rx * 4, rx * 4);
  ctx.restore();
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  w: number,
  h: number
): void {
  const iw = img.naturalWidth || w;
  const ih = img.naturalHeight || h;
  const scale = Math.max(w / iw, h / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
}

async function renderWallpaperToCanvas(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  options: BakeWallpaperOptions
): Promise<boolean> {
  if (options.customPhotoUrl) {
    const img = await loadImage(options.customPhotoUrl);
    if (img) {
      drawCoverImage(ctx, img, w, h);
      const dim = Math.max(0, Math.min(0.75, (options.customPhotoDim ?? 28) / 100));
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, `rgba(6, 14, 28, ${Math.min(1, dim + 0.12)})`);
      grad.addColorStop(0.48, `rgba(6, 14, 28, ${dim})`);
      grad.addColorStop(1, `rgba(6, 14, 28, ${Math.min(1, dim + 0.22)})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      return true;
    }
  }

  switch (options.wallpaper) {
    case "tide": {
      const img = options.tideAssetUrl ? await loadImage(options.tideAssetUrl) : null;
      if (img) {
        drawCoverImage(ctx, img, w, h);
        drawLinearGradient(ctx, w, h, 180, [
          [0, "rgba(7, 20, 36, 0.094)"],
          [0.6, "rgba(7, 20, 36, 0.031)"],
          [1, "rgba(7, 20, 36, 0.125)"],
        ]);
        return true;
      }
      drawLinearGradient(ctx, w, h, 140, [
        [0, "#102a46"],
        [0.45, "#245a73"],
        [0.72, "#5f7a96"],
        [1, "#d9a78c"],
      ]);
      return true;
    }
    case "harmony": {
      drawLinearGradient(ctx, w, h, 150, [
        [0, "#1b3668"],
        [0.34, "#2d5594"],
        [0.62, "#3d6cb3"],
        [1, "#244073"],
      ]);
      drawEllipticalRadial(ctx, w, h, 0.8, 0.82, 0.58, 0.5, "rgba(124, 168, 255, 0.62)", 0.62);
      drawEllipticalRadial(ctx, w, h, 0.24, 0.84, 0.64, 0.52, "rgba(168, 245, 220, 0.56)", 0.62);
      drawEllipticalRadial(ctx, w, h, 0.86, 0.24, 0.62, 0.58, "rgba(168, 178, 255, 0.68)", 0.64);
      drawEllipticalRadial(ctx, w, h, 0.14, 0.18, 0.68, 0.54, "rgba(162, 224, 255, 0.72)", 0.62);
      return true;
    }
    case "prism": {
      drawLinearGradient(ctx, w, h, 155, [
        [0, "#0d1330"],
        [0.42, "#1d2563"],
        [0.72, "#2b276b"],
        [1, "#132544"],
      ]);
      drawEllipticalRadial(ctx, w, h, 0.88, 0.82, 0.46, 0.42, "rgba(251, 146, 180, 0.34)", 0.6);
      drawEllipticalRadial(ctx, w, h, 0.54, 0.86, 0.6, 0.5, "rgba(94, 234, 212, 0.42)", 0.62);
      drawEllipticalRadial(ctx, w, h, 0.84, 0.22, 0.62, 0.56, "rgba(192, 132, 252, 0.52)", 0.62);
      drawEllipticalRadial(ctx, w, h, 0.18, 0.2, 0.64, 0.52, "rgba(56, 189, 248, 0.55)", 0.6);
      return true;
    }
    case "obsidian": {
      drawLinearGradient(ctx, w, h, 160, [
        [0, "#030408"],
        [0.52, "#080b14"],
        [1, "#09060b"],
      ]);
      drawEllipticalRadial(ctx, w, h, 0.64, 0.28, 0.42, 0.38, "rgba(147, 197, 253, 0.14)", 0.6);
      drawEllipticalRadial(ctx, w, h, 0.8, 0.78, 0.52, 0.46, "rgba(255, 102, 20, 0.28)", 0.62);
      drawEllipticalRadial(ctx, w, h, 0.22, 0.18, 0.56, 0.44, "rgba(37, 99, 235, 0.36)", 0.62);
      return true;
    }
    case "sakura": {
      drawLinearGradient(ctx, w, h, 160, [
        [0, "#16112b"],
        [0.46, "#372357"],
        [0.78, "#6b385c"],
        [1, "#2a1c38"],
      ]);
      drawEllipticalRadial(ctx, w, h, 0.72, 0.24, 0.52, 0.48, "rgba(232, 121, 168, 0.34)", 0.6);
      drawEllipticalRadial(ctx, w, h, 0.84, 0.78, 0.58, 0.52, "rgba(247, 184, 146, 0.48)", 0.62);
      drawEllipticalRadial(ctx, w, h, 0.16, 0.18, 0.62, 0.5, "rgba(167, 139, 250, 0.46)", 0.62);
      return true;
    }
    case "dusk":
    default: {
      drawLinearGradient(ctx, w, h, 165, [
        [0, "#172947"],
        [0.35, "#354b69"],
        [0.68, "#685775"],
        [1, "#a97c77"],
      ]);
      drawEllipticalRadial(ctx, w, h, 0.9, 0.1, 0.75, 0.65, "rgba(184, 152, 255, 0.2)", 0.6);
      drawEllipticalRadial(ctx, w, h, 0.16, 0.0, 0.75, 0.65, "rgba(142, 162, 255, 0.3)", 0.6);
      return true;
    }
  }
}

/** Bake a 1/4-res pre-blurred wallpaper into a shared PNG Blob URL. */
export async function bakeWallpaperGlassTexture(
  options: BakeWallpaperOptions
): Promise<BakedWallpaperResult | null> {
  if (typeof document === "undefined") return null;
  const { width, height } = computeQuarterResDimensions(
    options.viewportWidth,
    options.viewportHeight
  );
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  await renderWallpaperToCanvas(ctx, width, height, options);

  // Add subtle desktop vignette matching .grain radial gradient so baked tone matches
  if (options.viewportWidth >= 768) {
    drawEllipticalRadial(ctx, width, height, 0.5, 0.36, 0.65, 0.5, "rgba(0,0,0,0)", 0.44);
  }

  let imgData: ImageData;
  try {
    imgData = ctx.getImageData(0, 0, width, height);
  } catch {
    // Tainted custom image — gracefully fall back to live CSS backdrop-filter
    return null;
  }

  // Blur radius scaled to 1/4-res canvas
  const quarterRadius = Math.max(1, Math.round(options.blurPx / 4));
  const processed = applyClampedBoxBlurAndColorMatrix(imgData.data, width, height, quarterRadius);
  imgData.data.set(processed);
  ctx.putImageData(imgData, 0, 0);

  if (typeof canvas.toBlob === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (blob) {
      return {
        url: URL.createObjectURL(blob),
        width,
        height,
        isBlobUrl: true,
      };
    }
  }

  return {
    url: canvas.toDataURL("image/png"),
    width,
    height,
    isBlobUrl: false,
  };
}

export const SCROLLING_CARD_SELECTOR =
  ".card-light, .card-light-soft, .material-panel, .dashboard-panel, .home-action-card, .site-footer-safe > .glass";

export const SUBRES_CHROME_SELECTOR =
  ".liquid-brand, .liquid-toolbar, .liquid-mobile-dock, .liquid-popover, .liquid-sheet, .liquid-watch-nav";

function supportsScrollTimeline(): boolean {
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") return false;
  return CSS.supports("animation-timeline: scroll()");
}

function hasTransformedAncestor(el: HTMLElement): boolean {
  let cur = el.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = getComputedStyle(cur);
    if (
      (style.transform && style.transform !== "none") ||
      (style.filter && style.filter !== "none") ||
      (style.perspective && style.perspective !== "none")
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

const RELEVANT_GLASS_SELECTOR = `${SCROLLING_CARD_SELECTOR}, ${SUBRES_CHROME_SELECTOR}, .anime-backdrop`;

function isElementNode(node: Node | null): node is HTMLElement {
  return Boolean(node && node.nodeType === 1);
}

function isSelfInsertedGlassNode(el: HTMLElement): boolean {
  return el.classList.contains("lg-backdrop-clip") || el.classList.contains("bf-clip");
}

/**
 * Mounts the shared 1/4-res Glass Window backdrop onto scrolling cards on
 * static-wallpaper pages, and (when `liteActive` is true) mounts the 50%-res
 * `.bf-clip` sub-res live backdrop wrapper onto floating chrome.
 */
export function mountGlassWindowSystem(params: {
  blobUrl: string;
  liteActive: boolean;
  disabled?: boolean;
}): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  const { blobUrl, liteActive, disabled = false } = params;
  const root = document.documentElement;
  const useTimeline = supportsScrollTimeline();

  root.dataset.glassWindowMode = disabled
    ? "off"
    : useTimeline
      ? "timeline"
      : "fallback";

  // Dynamic concrete-pixel @keyframes stylesheet for Chrome 115+ animation-timeline: scroll(root y)
  let styleEl: HTMLStyleElement | null = null;
  let lastVw = -1;
  let lastVh = -1;
  let lastMaxScroll = -1;
  const updateScrollKeyframes = () => {
    if (!useTimeline || disabled) return;
    const vh = window.innerHeight || 844;
    const vw = window.innerWidth || 390;
    const maxScroll = Math.max(0, (document.documentElement.scrollHeight || vh) - vh);
    if (styleEl && vw === lastVw && vh === lastVh && maxScroll === lastMaxScroll) {
      return;
    }
    lastVw = vw;
    lastVh = vh;
    lastMaxScroll = maxScroll;
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "zenkai-lg-window-keyframes";
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = `@keyframes lg-window-scroll { from { transform: translate3d(0, 0, 0); } to { transform: translate3d(0, ${maxScroll}px, 0); } } :root { --lg-vw: ${vw}px; --lg-vh: ${vh}px; }`;
  };

  const trackedCards = new Map<HTMLElement, HTMLImageElement>();
  const visibleFallbackCards = new Set<HTMLElement>();
  const trackedChrome = new Set<HTMLElement>();

  const io =
    !useTimeline && typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(
          (entries) => {
            for (let i = 0; i < entries.length; i += 1) {
              const el = entries[i].target as HTMLElement;
              if (entries[i].isIntersecting) visibleFallbackCards.add(el);
              else visibleFallbackCards.delete(el);
            }
          },
          { rootMargin: "120px 0px" }
        )
      : null;

  const syncCardOffsetsBatch = (cards: Iterable<HTMLElement>) => {
    const measurements: Array<{
      img: HTMLImageElement;
      top: number;
      left: number;
    }> = [];
    const scrollY = window.scrollY;
    const scrollX = window.scrollX;

    // Pass 1 (Read phase): read all target card geometry before mutating any styles
    for (const card of cards) {
      if (!useTimeline && card.dataset.lgScrollSync !== "js") continue;
      const img = trackedCards.get(card);
      if (!img) continue;
      const rect = card.getBoundingClientRect();
      measurements.push({
        img,
        top: rect.top,
        left: rect.left,
      });
    }

    if (measurements.length === 0) return;

    // Pass 2 (Write phase): write style offsets using cached .lg-backdrop-img references
    if (useTimeline) {
      for (let i = 0; i < measurements.length; i += 1) {
        const m = measurements[i];
        // Position image relative to document origin; animation-timeline adds +scrollY
        m.img.style.top = `${-(m.top + scrollY)}px`;
        m.img.style.left = `${-(m.left + scrollX)}px`;
      }
    } else {
      for (let i = 0; i < measurements.length; i += 1) {
        const m = measurements[i];
        m.img.style.transform = `translate3d(${-m.left}px, ${-m.top}px, 0)`;
      }
    }
  };

  const attachCard = (card: HTMLElement): boolean => {
    if (disabled || trackedCards.has(card)) return false;
    // Skip nested glass elements or floating overlays/popovers/sheets/player pills
    if (
      card.closest(
        ".liquid-popover, .liquid-sheet, .liquid-dialog, .liquid-search, .native-player, .watch-player"
      )
    ) {
      return false;
    }
    if (card.parentElement?.closest(SCROLLING_CARD_SELECTOR)) return false;

    let clip = card.querySelector<HTMLSpanElement>(":scope > .lg-backdrop-clip");
    let img = clip?.querySelector<HTMLImageElement>(":scope > .lg-backdrop-img") ?? null;
    if (!clip) {
      clip = document.createElement("span");
      clip.className = "lg-backdrop-clip";
      clip.setAttribute("aria-hidden", "true");
      img = document.createElement("img");
      img.className = "lg-backdrop-img";
      img.alt = "";
      img.decoding = "sync";
      img.setAttribute("aria-hidden", "true");
      clip.appendChild(img);
      card.insertBefore(clip, card.firstChild);
    } else if (!img) {
      img = document.createElement("img");
      img.className = "lg-backdrop-img";
      img.alt = "";
      img.decoding = "sync";
      img.setAttribute("aria-hidden", "true");
      clip.appendChild(img);
    }
    if (img.src !== blobUrl) {
      img.src = blobUrl;
    }

    card.dataset.glassWindow = "ready";
    if (!useTimeline) {
      const needsJsSync = hasTransformedAncestor(card);
      card.dataset.lgScrollSync = needsJsSync ? "js" : "fixed";
      if (needsJsSync) {
        io?.observe(card);
      }
    }
    trackedCards.set(card, img);
    return true;
  };

  const attachSubResChrome = (el: HTMLElement) => {
    if (!liteActive || trackedChrome.has(el)) return;
    let clip = el.querySelector<HTMLSpanElement>(":scope > .bf-clip");
    if (!clip) {
      clip = document.createElement("span");
      clip.className = "bf-clip";
      clip.setAttribute("aria-hidden", "true");
      const inner = document.createElement("span");
      inner.className = "bf-clip__inner";
      clip.appendChild(inner);
      el.insertBefore(clip, el.firstChild);
    }
    el.dataset.bfSubres = "on";
    trackedChrome.add(el);
  };

  const cleanupCard = (card: HTMLElement) => {
    io?.unobserve(card);
    visibleFallbackCards.delete(card);
    delete card.dataset.glassWindow;
    delete card.dataset.lgScrollSync;
    card.querySelector(":scope > .lg-backdrop-clip")?.remove();
    trackedCards.delete(card);
  };

  const cleanupChrome = (el: HTMLElement) => {
    delete el.dataset.bfSubres;
    el.querySelector(":scope > .bf-clip")?.remove();
    trackedChrome.delete(el);
  };

  let syncRaf = 0;
  const runSync = () => {
    syncRaf = 0;
    updateScrollKeyframes();

    // Check if an anime-backdrop is currently active (e.g. AnimeDetail with banner)
    const animeBackdropActive = Boolean(document.querySelector(".anime-backdrop.is-active"));
    const effectiveDisabled = disabled || animeBackdropActive;

    for (const card of Array.from(trackedCards.keys())) {
      if (!card.isConnected || effectiveDisabled) {
        cleanupCard(card);
      }
    }
    if (!effectiveDisabled) {
      const newlyAttached: HTMLElement[] = [];
      document.querySelectorAll<HTMLElement>(SCROLLING_CARD_SELECTOR).forEach((card) => {
        if (attachCard(card)) {
          newlyAttached.push(card);
        }
      });
      if (newlyAttached.length > 0) {
        syncCardOffsetsBatch(newlyAttached);
      }
    }

    for (const chrome of Array.from(trackedChrome)) {
      if (!chrome.isConnected || !liteActive) {
        cleanupChrome(chrome);
      }
    }
    if (liteActive) {
      document.querySelectorAll<HTMLElement>(SUBRES_CHROME_SELECTOR).forEach(attachSubResChrome);
    }
  };

  const scheduleSync = () => {
    if (syncRaf) return;
    syncRaf = requestAnimationFrame(runSync);
  };

  const nodeTouchesGlass = (node: Node): boolean => {
    if (!isElementNode(node)) return false;
    if (isSelfInsertedGlassNode(node)) return false;
    if (trackedCards.has(node) || trackedChrome.has(node)) return true;
    if (node.matches(RELEVANT_GLASS_SELECTOR)) return true;
    if (node.querySelector(RELEVANT_GLASS_SELECTOR) !== null) return true;
    return false;
  };

  const mo = new MutationObserver((records) => {
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (record.type === "childList") {
        for (let j = 0; j < record.addedNodes.length; j += 1) {
          if (nodeTouchesGlass(record.addedNodes[j])) {
            scheduleSync();
            return;
          }
        }
        for (let j = 0; j < record.removedNodes.length; j += 1) {
          if (nodeTouchesGlass(record.removedNodes[j])) {
            scheduleSync();
            return;
          }
        }
      } else if (record.type === "attributes" && isElementNode(record.target)) {
        const target = record.target;
        if (isSelfInsertedGlassNode(target)) continue;
        if (
          trackedCards.has(target) ||
          trackedChrome.has(target) ||
          target.matches(RELEVANT_GLASS_SELECTOR) ||
          target.classList.contains("site-footer-safe")
        ) {
          scheduleSync();
          return;
        }
      }
    }
  });
  mo.observe(document.getElementById("root") ?? document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["class"],
  });

  const ro =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          updateScrollKeyframes();
          syncCardOffsetsBatch(trackedCards.keys());
        })
      : null;
  if (ro && document.body) {
    ro.observe(document.body);
  }

  const unsubScroll =
    !useTimeline
      ? subscribeScroll(() => {
          syncCardOffsetsBatch(visibleFallbackCards);
        })
      : () => {};

  runSync();

  return () => {
    if (syncRaf) cancelAnimationFrame(syncRaf);
    mo.disconnect();
    ro?.disconnect();
    io?.disconnect();
    unsubScroll();
    for (const card of Array.from(trackedCards.keys())) {
      cleanupCard(card);
    }
    for (const chrome of Array.from(trackedChrome)) {
      cleanupChrome(chrome);
    }
    styleEl?.remove();
    delete root.dataset.glassWindowMode;
  };
}
