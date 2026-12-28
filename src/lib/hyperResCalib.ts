// ─────────────────────────────────────────────────────────────
//  Calib-3: <15 ms Hardware Auto-Calibration for Auto AI
//
//  Runs 3 fast micro-probes once per (GPU renderer, version)
//  signature and caches the result in localStorage so Auto AI
//  picks the optimal DRS pixel budget and quality tier
//  (`hyperres-2x` | `easu` | `fast`) without ever stalling
//  first paint.
//
//  100% safe in headless / jsdom / WebGL-less environments.
// ─────────────────────────────────────────────────────────────

import type { DrsDeviceTier } from "./anime4kPresets.js";
import {
  classifyMobileGpuRenderer,
  type FastTierShaderProfileId,
  type MobileGpuClass,
} from "./mobileGpuClassifier.js";

export type CalibQualityTier = "hyperres-2x" | "easu" | "fast";

export interface CalibProbeTiming {
  name: "upload" | "easu" | "hyperres-2x" | "tmu";
  durationMs: number;
  skipped: boolean;
}

export interface Calib3Result {
  version: number;
  gpuSignature: string;
  qualityTier: CalibQualityTier;
  drsTier: DrsDeviceTier;
  /** Optional mobile GPU class & recommended Wave 2 fast-tier profile. */
  mobileGpuClass?: MobileGpuClass;
  recommendedFastProfile?: FastTierShaderProfileId;
  totalElapsedMs: number;
  probes: CalibProbeTiming[];
  fromCache: boolean;
  softwareRenderer: boolean;
  timestampMs: number;
}

export interface CalibStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export interface Calib3Options {
  /** Override GPU signature (e.g. from WEBGL_debug_renderer_info) for deterministic tests. */
  gpuSignature?: string;
  /** Override WebGL2 probe runner for deterministic tests. */
  runProbe?: (probeName: CalibProbeTiming["name"]) => number;
  /** Override wall-clock timer (ms). */
  nowFn?: () => number;
  /** Override localStorage for tests. */
  storage?: CalibStorageLike | null;
  /** Total calibration budget in ms. Default: 14 (< 15ms hard cap). */
  budgetMs?: number;
  /** Force re-run ignoring cache. */
  force?: boolean;
  /** Device hints when WebGL probe is unavailable. */
  isMobile?: boolean;
  hasWebGPU?: boolean;
}

export const CALIB3_VERSION = 1;
export const CALIB3_BUDGET_MS = 14;
export const CALIB3_STORAGE_PREFIX = "zenkai-hyperres-calib-v1:";

const SOFTWARE_GPU_RE = /swiftshader|llvmpipe|softpipe|software|basic render driver|warp|mesa offscreen/i;
const DISCRETE_GPU_RE = /rtx|gtx|radeon rx|geforce|apple m[1-9]|adreno \(tm\) [78]\d\d|immortalis/i;

function sanitizeSignature(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .slice(0, 96) || "unknown-gpu";
}

function getDefaultStorage(): CalibStorageLike | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // private browsing / sandboxed iframe
  }
  return null;
}

export function detectGpuSignature(): {
  signature: string;
  rawRenderer: string;
  softwareRenderer: boolean;
} {
  if (typeof document === "undefined") {
    return { signature: "headless-nogpu", rawRenderer: "headless-nogpu", softwareRenderer: true };
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 4;
    canvas.height = 4;
    const gl =
      (canvas.getContext("webgl2", { powerPreference: "high-performance" }) as WebGL2RenderingContext | null) ||
      (canvas.getContext("webgl") as WebGLRenderingContext | null);
    if (!gl) {
      return { signature: "no-webgl", rawRenderer: "no-webgl", softwareRenderer: true };
    }
    let renderer = "";
    try {
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      if (ext) {
        renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "");
      }
    } catch {
      // ignore masked renderer
    }
    if (!renderer) {
      renderer = String(gl.getParameter(gl.RENDERER) ?? "webgl-generic");
    }
    const version = String(gl.getParameter(gl.VERSION) ?? "");
    const softwareRenderer = SOFTWARE_GPU_RE.test(renderer);
    try {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // ignore
    }
    canvas.width = 0;
    canvas.height = 0;
    return {
      signature: sanitizeSignature(`${renderer}__${version}`),
      rawRenderer: renderer,
      softwareRenderer,
    };
  } catch {
    return { signature: "probe-error", rawRenderer: "probe-error", softwareRenderer: true };
  }
}

export function readCachedCalib3(
  gpuSignature: string,
  storage: CalibStorageLike | null = getDefaultStorage()
): Calib3Result | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(`${CALIB3_STORAGE_PREFIX}${sanitizeSignature(gpuSignature)}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Calib3Result>;
    if (
      parsed &&
      parsed.version === CALIB3_VERSION &&
      (parsed.qualityTier === "hyperres-2x" ||
        parsed.qualityTier === "easu" ||
        parsed.qualityTier === "fast") &&
      typeof parsed.drsTier === "string"
    ) {
      return {
        version: CALIB3_VERSION,
        gpuSignature: parsed.gpuSignature || sanitizeSignature(gpuSignature),
        qualityTier: parsed.qualityTier,
        drsTier: parsed.drsTier as DrsDeviceTier,
        mobileGpuClass: parsed.mobileGpuClass,
        recommendedFastProfile: parsed.recommendedFastProfile,
        totalElapsedMs: Number(parsed.totalElapsedMs) || 0,
        probes: Array.isArray(parsed.probes) ? parsed.probes : [],
        fromCache: true,
        softwareRenderer: Boolean(parsed.softwareRenderer),
        timestampMs: Number(parsed.timestampMs) || 0,
      };
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function writeCachedCalib3(
  result: Calib3Result,
  storage: CalibStorageLike | null
): void {
  if (!storage) return;
  try {
    storage.setItem(
      `${CALIB3_STORAGE_PREFIX}${sanitizeSignature(result.gpuSignature)}`,
      JSON.stringify({ ...result, fromCache: true })
    );
  } catch {
    // ignore quota errors
  }
}

/**
 * Disambiguates `Mali-G57 MP1` vs `Mali-G57 MC2/MC3` from the `<15 ms` Calib-3
 * TMU micro-probe duration. Faster TMU throughput (`<= 2.2 ms`) indicates MC2/MC3
 * (`1.38 Mpx` mobile-balanced cap); slower TMU indicates MP1 (`0.92 Mpx` 720p cap).
 */
export function disambiguateMaliG57ViaTmu(tmuDurationMs: number): {
  gpuClass: "mali-g57-mp1" | "mali-g57-mc2";
  drsTier: "mobile-mali-mid" | "mobile-balanced";
} {
  if (Number.isFinite(tmuDurationMs) && tmuDurationMs > 0 && tmuDurationMs <= 2.2) {
    return { gpuClass: "mali-g57-mc2", drsTier: "mobile-balanced" };
  }
  return { gpuClass: "mali-g57-mp1", drsTier: "mobile-mali-mid" };
}

/**
 * Classifies Calib-3 probe timings into an optimal quality tier and DRS budget,
 * integrating `classifyMobileGpuRenderer()` and Mali-G57 TMU disambiguation.
 */
export function classifyCalib3Timings(params: {
  probes: CalibProbeTiming[];
  totalElapsedMs: number;
  softwareRenderer: boolean;
  gpuSignature: string;
  isMobile?: boolean;
  hasWebGPU?: boolean;
}): {
  qualityTier: CalibQualityTier;
  drsTier: DrsDeviceTier;
  mobileGpuClass?: MobileGpuClass;
  recommendedFastProfile?: FastTierShaderProfileId;
} {
  if (params.softwareRenderer) {
    return {
      qualityTier: "fast",
      drsTier: "mobile-ultra-low",
      mobileGpuClass: "software",
      recommendedFastProfile: "hyperres-2x-nano",
    };
  }

  const hyperProbe = params.probes.find((p) => p.name === "hyperres-2x");
  const easuProbe = params.probes.find((p) => p.name === "easu");
  const tmuProbe = params.probes.find((p) => p.name === "tmu");
  const isDiscrete = DISCRETE_GPU_RE.test(params.gpuSignature);
  const mobileClass = params.isMobile ? classifyMobileGpuRenderer(params.gpuSignature) : null;

  if (mobileClass && mobileClass.gpuClass !== "unknown" && mobileClass.gpuClass !== "flagship-mobile") {
    let resolvedClass: MobileGpuClass = mobileClass.gpuClass;
    let resolvedDrsTier: DrsDeviceTier = mobileClass.drsTier;
    if (mobileClass.needsTmuProbe && tmuProbe && !tmuProbe.skipped) {
      const disambig = disambiguateMaliG57ViaTmu(tmuProbe.durationMs);
      resolvedClass = disambig.gpuClass;
      resolvedDrsTier = disambig.drsTier;
    }
    const fastProfile: FastTierShaderProfileId =
      mobileClass.recommendedProfile === "hyperres-2x-nano"
        ? "hyperres-2x-nano"
        : mobileClass.recommendedProfile === "hyperres-2x-fast"
          ? "hyperres-2x-fast"
          : "hyperres-2x-lite-v2";
    return {
      qualityTier: fastProfile === "hyperres-2x-nano" ? "fast" : "easu",
      drsTier: resolvedDrsTier,
      mobileGpuClass: resolvedClass,
      recommendedFastProfile: fastProfile,
    };
  }

  // If Probe 3 ran and completed quickly, GPU handles full HyperRes-2× easily
  if (hyperProbe && !hyperProbe.skipped && hyperProbe.durationMs <= 4.5 && params.totalElapsedMs <= 12) {
    if (params.isMobile) {
      return {
        qualityTier: "hyperres-2x",
        drsTier: isDiscrete || params.hasWebGPU ? "flagship-mobile" : "mobile-balanced",
        mobileGpuClass: mobileClass?.gpuClass,
        recommendedFastProfile: "hyperres-2x-lite-v2",
      };
    }
    return {
      qualityTier: "hyperres-2x",
      drsTier: isDiscrete ? "desktop-dgpu" : "theater-igpu",
    };
  }

  // Medium GPU: EASU tier with balanced DRS budget
  if (easuProbe && !easuProbe.skipped && easuProbe.durationMs <= 5.5) {
    return {
      qualityTier: "easu",
      drsTier: params.isMobile ? "mobile-balanced" : "inline-desktop",
      mobileGpuClass: mobileClass?.gpuClass,
      recommendedFastProfile: "hyperres-2x-lite-v2",
    };
  }

  // Low-end / budget-exhausted GPU: Fast shader tier
  return {
    qualityTier: "fast",
    drsTier: params.isMobile ? "mobile-balanced" : "inline-desktop",
    mobileGpuClass: mobileClass?.gpuClass,
    recommendedFastProfile: "hyperres-2x-fast",
  };
}

interface GpuMicroProbeSession {
  run: (probeName: CalibProbeTiming["name"], nowFn: () => number) => number;
  dispose: () => void;
}

const CALIB_VERT_SRC = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const CALIB_FRAG_SRC = `
precision mediump float;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform float uTaps;
varying vec2 vUv;
void main() {
  vec4 acc = texture2D(uTex, vUv);
  if (uTaps > 1.5) {
    acc += texture2D(uTex, vUv + vec2(uTexel.x, 0.0));
    acc += texture2D(uTex, vUv - vec2(uTexel.x, 0.0));
    acc += texture2D(uTex, vUv + vec2(0.0, uTexel.y));
    acc += texture2D(uTex, vUv - vec2(0.0, uTexel.y));
  }
  if (uTaps > 5.5) {
    acc += texture2D(uTex, vUv + uTexel);
    acc += texture2D(uTex, vUv - uTexel);
    acc += texture2D(uTex, vUv + vec2(uTexel.x, -uTexel.y));
    acc += texture2D(uTex, vUv + vec2(-uTexel.x, uTexel.y));
  }
  gl_FragColor = acc * (1.0 / max(1.0, uTaps));
}
`;

/**
 * Creates a real offscreen WebGL2/WebGL1 GPU TMU micro-probe session.
 * Measures actual texture upload + multi-tap TMU draw throughput in `< 15 ms`
 * and releases the probe context immediately on `dispose()`.
 * Returns `null` safely in headless / jsdom / WebGL-less environments.
 */
function createGpuMicroProbeSession(): GpuMicroProbeSession | null {
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 96;
    canvas.height = 96;
    const gl =
      (canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: "high-performance",
      }) as WebGLRenderingContext | null) ||
      (canvas.getContext("webgl", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
      }) as WebGLRenderingContext | null);
    if (!gl) {
      canvas.width = 0;
      canvas.height = 0;
      return null;
    }

    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    const prog = gl.createProgram();
    if (!vs || !fs || !prog) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (prog) gl.deleteProgram(prog);
      try {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        // ignore
      }
      canvas.width = 0;
      canvas.height = 0;
      return null;
    }
    gl.shaderSource(vs, CALIB_VERT_SRC);
    gl.compileShader(vs);
    gl.shaderSource(fs, CALIB_FRAG_SRC);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS) || !gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      gl.deleteProgram(prog);
      try {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        // ignore
      }
      canvas.width = 0;
      canvas.height = 0;
      return null;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      try {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        // ignore
      }
      canvas.width = 0;
      canvas.height = 0;
      return null;
    }

    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(prog, "aPos");
    const uTex = gl.getUniformLocation(prog, "uTex");
    const uTexel = gl.getUniformLocation(prog, "uTexel");
    const uTaps = gl.getUniformLocation(prog, "uTaps");

    const tex = gl.createTexture();
    const texSize = 64;
    const texPixels = new Uint8Array(texSize * texSize * 4);
    for (let i = 0; i < texPixels.length; i += 4) {
      texPixels[i] = (i >> 2) & 0xff;
      texPixels[i + 1] = ((i >> 4) * 3) & 0xff;
      texPixels[i + 2] = ((i >> 3) * 5) & 0xff;
      texPixels[i + 3] = 255;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, texSize, texSize, 0, gl.RGBA, gl.UNSIGNED_BYTE, texPixels);

    const readback = new Uint8Array(4);

    return {
      run(probeName, nowFn) {
        const t0 = nowFn();
        gl.useProgram(prog);
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        if (probeName === "upload") {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, texSize, texSize, gl.RGBA, gl.UNSIGNED_BYTE, texPixels);
        }
        const taps = probeName === "upload" ? 1 : probeName === "easu" ? 5 : 9;
        const passes = probeName === "hyperres-2x" ? 3 : probeName === "tmu" ? 2 : 1;
        gl.uniform1i(uTex, 0);
        gl.uniform2f(uTexel, 1 / texSize, 1 / texSize);
        gl.uniform1f(uTaps, taps);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        if (posLoc >= 0) {
          gl.enableVertexAttribArray(posLoc);
          gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
        }
        for (let p = 0; p < passes; p += 1) {
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
        // Single 1x1 pixel sync ensures GPU TMU work actually completes before stopping the clock
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, readback);
        return Math.max(0.05, nowFn() - t0);
      },
      dispose() {
        try {
          gl.deleteTexture(tex);
          gl.deleteBuffer(vbo);
          gl.deleteProgram(prog);
          gl.getExtension("WEBGL_lose_context")?.loseContext();
        } catch {
          // ignore cleanup errors
        }
        canvas.width = 0;
        canvas.height = 0;
      },
    };
  } catch {
    return null;
  }
}

function headlessFallbackProbe(probeName: CalibProbeTiming["name"], nowFn: () => number): number {
  const t0 = nowFn();
  // Safe deterministic fallback when no WebGL context is available (headless/jsdom/SSR)
  const elapsed = nowFn() - t0;
  const baseline =
    probeName === "upload" ? 0.4 : probeName === "tmu" ? 1.2 : probeName === "easu" ? 1.0 : 1.8;
  return Math.max(0.05, elapsed > 0 ? elapsed : baseline);
}

/**
 * Runs the `< 15 ms` Calib-3 hardware auto-calibration once per GPU signature,
 * returning the cached result immediately on subsequent runs.
 */
export function runCalib3(options: Calib3Options = {}): Calib3Result {
  const nowFn =
    options.nowFn ??
    (() => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()));
  const storage = options.storage !== undefined ? options.storage : getDefaultStorage();
  const budgetMs = Math.max(2, Math.min(CALIB3_BUDGET_MS, options.budgetMs ?? CALIB3_BUDGET_MS));

  const detected = options.gpuSignature
    ? {
        signature: sanitizeSignature(options.gpuSignature),
        rawRenderer: options.gpuSignature,
        softwareRenderer: SOFTWARE_GPU_RE.test(options.gpuSignature),
      }
    : detectGpuSignature();

  if (!options.force) {
    const cached = readCachedCalib3(detected.signature, storage);
    if (cached) {
      return cached;
    }
  }

  const isMobile =
    options.isMobile ??
    (typeof navigator !== "undefined" && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent));
  const rawSignature = options.gpuSignature ?? detected.rawRenderer;
  const mobileHint = isMobile ? classifyMobileGpuRenderer(rawSignature) : null;

  const startMs = nowFn();
  const probeNames: CalibProbeTiming["name"][] = mobileHint?.needsTmuProbe
    ? ["upload", "easu", "hyperres-2x", "tmu"]
    : ["upload", "easu", "hyperres-2x"];
  const probes: CalibProbeTiming[] = [];

  if (!detected.softwareRenderer) {
    const gpuProbeSession = options.runProbe ? null : createGpuMicroProbeSession();
    try {
      for (const name of probeNames) {
        const elapsedSoFar = nowFn() - startMs;
        if (elapsedSoFar >= budgetMs) {
          probes.push({ name, durationMs: 0, skipped: true });
          continue;
        }
        const durationMs = options.runProbe
          ? Math.max(0, options.runProbe(name))
          : gpuProbeSession
            ? gpuProbeSession.run(name, nowFn)
            : headlessFallbackProbe(name, nowFn);
        probes.push({ name, durationMs, skipped: false });
      }
    } finally {
      gpuProbeSession?.dispose();
    }
  } else {
    for (const name of probeNames) {
      probes.push({ name, durationMs: 0, skipped: true });
    }
  }

  const totalElapsedMs = Math.max(
    0,
    Math.round((nowFn() - startMs) * 100) / 100
  );

  const classified = classifyCalib3Timings({
    probes,
    totalElapsedMs,
    softwareRenderer: detected.softwareRenderer,
    gpuSignature: rawSignature,
    isMobile,
    hasWebGPU: options.hasWebGPU,
  });

  const result: Calib3Result = {
    version: CALIB3_VERSION,
    gpuSignature: detected.signature,
    qualityTier: classified.qualityTier,
    drsTier: classified.drsTier,
    mobileGpuClass: classified.mobileGpuClass,
    recommendedFastProfile: classified.recommendedFastProfile,
    totalElapsedMs,
    probes,
    fromCache: false,
    softwareRenderer: detected.softwareRenderer,
    timestampMs: Date.now(),
  };

  writeCachedCalib3(result, storage);
  return result;
}

/**
 * Schedules `runCalib3` non-blockingly so it never stalls first paint.
 */
export function scheduleCalib3(
  options: Calib3Options = {}
): Promise<Calib3Result> {
  return new Promise((resolve) => {
    const run = () => resolve(runCalib3(options));
    if (typeof window !== "undefined") {
      const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
      if (typeof ric === "function") {
        ric(run, { timeout: 250 });
        return;
      }
    }
    globalThis.setTimeout(run, 0);
  });
}
