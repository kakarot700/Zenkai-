// ─────────────────────────────────────────────────────────────
//  Lazy-loaded ASS/SSA Subtitle Engine (Single-Threaded WASM libass)
//
//  Imported ONLY via dynamic `import("@/lib/assRenderer")` when an .ass/.ssa
//  track is selected, keeping 0 kB in the entry payload and WatchAnime chunk.
//  - Uses jassub in single-threaded WASM mode (no SharedArrayBuffer / COOP/COEP).
//  - Caps canvas resolution & libass memory on low-RAM Android devices.
//  - Falls back cleanly to parsed ASS dialogue cues if WebAssembly/Worker
//    initialization fails on constrained Chrome 64 WebViews.
// ─────────────────────────────────────────────────────────────

import type { JassubOptions } from "jassub";
import type { GraphicsTier } from "@/lib/graphicsTier";
import {
  type SubtitleSegment,
  type SubtitleVerticalBand,
  type VttCue,
} from "@/lib/subtitles";

export interface AssMountOptions {
  video: HTMLVideoElement;
  subContent: string;
  timeOffset: number;
  graphicsTier?: GraphicsTier;
  deviceMemoryGb?: number;
  onFallback?: (cues: VttCue[]) => void;
}

export interface AssRendererHandle {
  mode: "wasm" | "fallback";
  fallbackCues?: VttCue[];
  setTimeOffset: (offsetSeconds: number) => void;
  resize: () => void;
  dispose: () => void;
}

export interface AssRuntimeLimits {
  isLowMemory: boolean;
  prescaleFactor: number;
  prescaleHeightLimit: number;
  maxRenderHeight: number;
  libassMemoryLimit: number;
  libassGlyphLimit: number;
  dropAllBlur: boolean;
}

/**
 * Compute conservative canvas & libass cache limits for 2 GB Android devices
 * (`graphicsTier === "lite"` or `navigator.deviceMemory <= 2`).
 */
export function resolveAssRuntimeLimits(
  graphicsTier?: GraphicsTier,
  deviceMemoryGb?: number
): AssRuntimeLimits {
  const mem =
    typeof deviceMemoryGb === "number" && Number.isFinite(deviceMemoryGb)
      ? deviceMemoryGb
      : typeof navigator !== "undefined" &&
          typeof (navigator as { deviceMemory?: number }).deviceMemory === "number"
        ? (navigator as { deviceMemory?: number }).deviceMemory!
        : 4;

  const isLowMemory = graphicsTier === "lite" || mem <= 2;
  if (isLowMemory) {
    return {
      isLowMemory: true,
      prescaleFactor: 0.75,
      prescaleHeightLimit: 540,
      maxRenderHeight: 720,
      libassMemoryLimit: 32,
      libassGlyphLimit: 1000,
      dropAllBlur: true,
    };
  }
  return {
    isLowMemory: false,
    prescaleFactor: 1.0,
    prescaleHeightLimit: 1080,
    maxRenderHeight: 1080,
    libassMemoryLimit: 64,
    libassGlyphLimit: 2000,
    dropAllBlur: false,
  };
}

function parseAssTimestamp(raw: string): number {
  const m = /^\s*(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})\s*$/.exec(raw);
  if (!m) return Number.NaN;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const fracRaw = m[4];
  const frac = fracRaw.length === 2 ? Number(fracRaw) / 100 : Number(fracRaw) / Math.pow(10, fracRaw.length);
  return h * 3600 + min * 60 + sec + frac;
}

function parseAssColorToHex(bgrRaw: string): string | undefined {
  const hex = bgrRaw.replace(/^&?H?/i, "").replace(/&$/, "").trim();
  if (!/^[0-9a-f]{6,8}$/i.test(hex)) return undefined;
  // ASS uses &HBBGGRR& (or &HAABBGGRR&)
  const bgr = hex.length === 8 ? hex.slice(2) : hex;
  const bb = bgr.slice(0, 2);
  const gg = bgr.slice(2, 4);
  const rr = bgr.slice(4, 6);
  return `#${rr}${gg}${bb}`.toLowerCase();
}

function parseAssLineToSegments(rawLine: string): {
  segments: SubtitleSegment[];
  band?: SubtitleVerticalBand;
} {
  let band: SubtitleVerticalBand | undefined;
  let italic = false;
  let bold = false;
  let underline = false;
  let color: string | undefined;
  const segments: SubtitleSegment[] = [];

  const tokens = rawLine.split(/(\{[^}]*\})/g);
  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith("{") && token.endsWith("}")) {
      const inner = token.slice(1, -1);
      // Skip vector drawing blocks (`\p1`..`\p9`)
      if (/\\p[1-9]/.test(inner)) {
        return { segments: [] };
      }
      const anMatch = /\\an([1-9])/.exec(inner);
      if (anMatch) {
        const an = Number(anMatch[1]);
        if (an >= 7) band = "top";
        else if (an >= 4) band = "middle";
        else band = "bottom";
      }
      if (/\\i1\b/.test(inner)) italic = true;
      else if (/\\i0\b/.test(inner)) italic = false;
      if (/\\b(?:1|[6-9]00)\b/.test(inner)) bold = true;
      else if (/\\b0\b/.test(inner)) bold = false;
      if (/\\u1\b/.test(inner)) underline = true;
      else if (/\\u0\b/.test(inner)) underline = false;
      const colorMatch = /\\(?:1?c)(&H[0-9a-fA-F]{6,8}&?)/.exec(inner);
      if (colorMatch) {
        color = parseAssColorToHex(colorMatch[1]);
      }
      if (/\\r(?:\\|$)/.test(inner)) {
        italic = false;
        bold = false;
        underline = false;
        color = undefined;
      }
      continue;
    }

    const cleanText = token.replace(/\\h/g, " ");
    if (!cleanText) continue;
    const seg: SubtitleSegment = { text: cleanText };
    if (italic) seg.italic = true;
    if (bold) seg.bold = true;
    if (underline) seg.underline = true;
    if (color) seg.color = color;

    const prev = segments[segments.length - 1];
    if (
      prev &&
      Boolean(prev.italic) === Boolean(seg.italic) &&
      Boolean(prev.bold) === Boolean(seg.bold) &&
      Boolean(prev.underline) === Boolean(seg.underline) &&
      prev.color === seg.color
    ) {
      prev.text += seg.text;
    } else {
      segments.push(seg);
    }
  }

  if (segments.length) {
    segments[0] = { ...segments[0], text: segments[0].text.replace(/^\s+/, "") };
    const last = segments.length - 1;
    segments[last] = { ...segments[last], text: segments[last].text.replace(/\s+$/, "") };
  }
  return {
    segments: segments.filter((s) => s.text.length > 0),
    band,
  };
}

/**
 * Lightweight ASS/SSA `[Events]` Dialogue parser used as a graceful fallback
 * when WebAssembly or Web Worker initialization fails on older Chrome 64 WebViews.
 */
export function parseAssFallbackCues(subContent: string): VttCue[] {
  if (!subContent) return [];
  const lines = subContent.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let inEvents = false;
  let formatFields: string[] = [
    "layer",
    "start",
    "end",
    "style",
    "name",
    "marginl",
    "marginr",
    "marginv",
    "effect",
    "text",
  ];
  const cues: VttCue[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(";")) continue;

    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inEvents = /^\[Events\]$/i.test(trimmed);
      continue;
    }
    if (!inEvents) continue;

    if (/^Format\s*:/i.test(trimmed)) {
      formatFields = trimmed
        .slice(trimmed.indexOf(":") + 1)
        .split(",")
        .map((f) => f.trim().toLowerCase());
      continue;
    }

    if (!/^Dialogue\s*:/i.test(trimmed)) continue;
    const payload = trimmed.slice(trimmed.indexOf(":") + 1);
    const parts: string[] = [];
    let cursor = 0;
    const textIndex = formatFields.indexOf("text");
    const splitCount = textIndex >= 0 ? textIndex : formatFields.length - 1;

    for (let i = 0; i < splitCount; i += 1) {
      const comma = payload.indexOf(",", cursor);
      if (comma < 0) break;
      parts.push(payload.slice(cursor, comma));
      cursor = comma + 1;
    }
    parts.push(payload.slice(cursor));

    const startIdx = formatFields.indexOf("start");
    const endIdx = formatFields.indexOf("end");
    if (startIdx < 0 || endIdx < 0 || parts.length <= Math.max(startIdx, endIdx)) continue;

    const start = parseAssTimestamp(parts[startIdx]);
    const end = parseAssTimestamp(parts[endIdx]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const rawText = parts[textIndex >= 0 ? textIndex : parts.length - 1] ?? "";
    const subLines = rawText.split(/\\N|\\n/g);
    const parsedLines: SubtitleSegment[][] = [];
    let band: SubtitleVerticalBand | undefined;

    for (const subLine of subLines) {
      const res = parseAssLineToSegments(subLine);
      if (res.band && !band) band = res.band;
      if (res.segments.length > 0) parsedLines.push(res.segments);
    }

    const plainText = parsedLines.map((segs) => segs.map((s) => s.text).join("")).join("\n");
    if (!plainText) continue;

    const cue: VttCue = { start, end, text: plainText, lines: parsedLines };
    if (band) cue.band = band;
    cues.push(cue);
  }

  cues.sort((a, b) => a.start - b.start);
  return cues;
}

export function canUseAssWasm(): boolean {
  if (
    typeof window === "undefined" ||
    typeof WebAssembly === "undefined" ||
    typeof Worker === "undefined" ||
    typeof HTMLCanvasElement === "undefined"
  ) {
    return false;
  }
  // Parked Capacitor file:// origins cannot spawn module/classic Web Workers reliably
  try {
    if (window.location?.protocol === "file:") {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Mount the lazy WASM libass renderer (`jassub`) over the active `<video>` element.
 * Dual-path design: gracefully falls back to `parseAssFallbackCues` with zero
 * uncaught errors whenever Worker/WASM/OffscreenCanvas or parked Capacitor assets
 * are unavailable or fail at runtime.
 */
export async function mountAssRenderer(options: AssMountOptions): Promise<AssRendererHandle> {
  const { video, subContent, timeOffset, graphicsTier, deviceMemoryGb, onFallback } = options;

  const createFallbackHandle = (notify = false): AssRendererHandle => {
    const fallbackCues = parseAssFallbackCues(subContent);
    if (notify && onFallback) {
      try {
        onFallback(fallbackCues);
      } catch {
        /* ignore consumer callback errors */
      }
    }
    return {
      mode: "fallback",
      fallbackCues,
      setTimeOffset: () => undefined,
      resize: () => undefined,
      dispose: () => undefined,
    };
  };

  if (!canUseAssWasm()) {
    return createFallbackHandle(true);
  }

  const limits = resolveAssRuntimeLimits(graphicsTier, deviceMemoryGb);
  let instance: import("jassub").default | null = null;
  let disposed = false;
  let fellBack = false;

  const cleanupDom = () => {
    if (!instance) return;
    const canvas = instance._canvas;
    const parent = instance._canvasParent;
    try {
      instance.destroy();
    } catch {
      /* ignore teardown errors */
    }
    if (canvas) {
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch {
        /* ignore if offscreen-transferred */
      }
      canvas.remove();
    }
    if (parent && parent.parentNode) {
      parent.remove();
    }
    instance = null;
  };

  const triggerRuntimeFallback = () => {
    if (disposed || fellBack) return;
    fellBack = true;
    cleanupDom();
    if (onFallback) {
      onFallback(parseAssFallbackCues(subContent));
    }
  };

  try {
    const [
      { default: JASSUB },
      { default: jassubWorkerUrl },
      { default: jassubWasmUrl },
      { default: defaultFontUrl },
    ] = await Promise.all([
      import("jassub"),
      import("./jassubWorker?worker&url"),
      import("jassub/dist/jassub-worker.wasm?url"),
      import("jassub/dist/default.woff2?url"),
    ]);

    if (disposed) {
      return createFallbackHandle();
    }

    const jassubOpts: JassubOptions = {
      video,
      subContent,
      timeOffset,
      workerUrl: jassubWorkerUrl,
      wasmUrl: jassubWasmUrl,
      availableFonts: {
        "liberation sans": defaultFontUrl,
      },
      fallbackFont: "liberation sans",
      // Single-threaded main-canvas mode avoids OffscreenCanvas + SharedArrayBuffer requirements
      offscreenRender: false,
      useLocalFonts: false,
      prescaleFactor: limits.prescaleFactor,
      prescaleHeightLimit: limits.prescaleHeightLimit,
      maxRenderHeight: limits.maxRenderHeight,
      libassMemoryLimit: limits.libassMemoryLimit,
      libassGlyphLimit: limits.libassGlyphLimit,
      dropAllBlur: limits.dropAllBlur,
    };

    instance = new JASSUB(jassubOpts);

    // Position the JASSUB overlay container directly above the <video> and below player HUD
    if (instance._canvasParent) {
      instance._canvasParent.style.position = "absolute";
      instance._canvasParent.style.top = "0";
      instance._canvasParent.style.left = "0";
      instance._canvasParent.style.width = "100%";
      instance._canvasParent.style.height = "100%";
      instance._canvasParent.style.pointerEvents = "none";
      instance._canvasParent.style.zIndex = "18";
      instance._canvasParent.setAttribute("data-testid", "ass-subtitle-canvas");
    }

    instance.addEventListener("error", () => {
      triggerRuntimeFallback();
    });

    const readyPromise = instance._loaded ?? instance.ready;
    if (readyPromise) {
      await Promise.race([
        readyPromise,
        new Promise<never>((_, reject) => {
          window.setTimeout(() => reject(new Error("JASSUB init timeout")), 10_000);
        }),
      ]);
    }

    if (disposed || fellBack) {
      cleanupDom();
      return createFallbackHandle();
    }

    try {
      instance.resize(0, 0, 0, 0, true);
    } catch {
      /* ignore */
    }

    return {
      mode: "wasm",
      setTimeOffset: (nextOffset: number) => {
        if (!instance || disposed || fellBack) return;
        instance.timeOffset = nextOffset;
        try {
          instance.resize(0, 0, 0, 0, true);
        } catch {
          /* ignore */
        }
      },
      resize: () => {
        if (!instance || disposed || fellBack) return;
        try {
          instance.resize(0, 0, 0, 0, false);
        } catch {
          /* ignore */
        }
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        cleanupDom();
      },
    };
  } catch {
    cleanupDom();
    return createFallbackHandle();
  }
}
