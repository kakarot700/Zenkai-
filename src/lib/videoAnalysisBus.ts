// ─────────────────────────────────────────────────────────────
//  Unified Triple-PBO Video Analysis Bus (16×10 / 8×5)
//
//  Single shared low-res GPU-to-CPU analysis pipeline feeding:
//   1. ITU-R BT.1702 Photosensitive Flash Guard
//   2. Hysteresis Smart Adaptive Subtitle Vision
//   3. 8×5 Edge Ambilight
//
//  Backends:
//   - Tier A (WebGL2 Hardware GPU): Triple-PBO (`PIXEL_PACK_BUFFER` × 3)
//     async non-blocking `readPixels` + `fenceSync` (`clientWaitSync(..., 0)`)
//     so GPU-to-CPU readback NEVER stalls the compositor or playback thread.
//   - Tier B (WebGL1 / Software GPU / Chrome 64+): Single shared throttled
//     Canvas2D `16×10` (`willReadFrequently: true`) fallback.
//
//  Zero-Waste Idle Guarantee:
//   - When 0 consumers are active, or video is paused, or `document.hidden`
//     is true, or stream is CORS-tainted: 0 draws, 0 uploads, 0 readbacks.
// ─────────────────────────────────────────────────────────────

import {
  type ZenkaiGpuHub,
  type ZenkaiGpuVideoLike,
  type ZenkaiSharedGlLike,
} from "./zenkaiGpuHub.js";

export const ANALYSIS_BUS_WIDTH = 16;
export const ANALYSIS_BUS_HEIGHT = 10;
export const ANALYSIS_BUS_BYTE_LENGTH = ANALYSIS_BUS_WIDTH * ANALYSIS_BUS_HEIGHT * 4; // 640 bytes
export const AMBILIGHT_GRID_WIDTH = 8;
export const AMBILIGHT_GRID_HEIGHT = 5;
export const AMBILIGHT_GRID_BYTE_LENGTH = AMBILIGHT_GRID_WIDTH * AMBILIGHT_GRID_HEIGHT * 4; // 160 bytes
/** 24 Hz ITU-R BT.1702 flash-transition tap interval (~41.67 ms). */
export const BT1702_24HZ_INTERVAL_MS = 42;

export type VideoAnalysisBackend = "webgl2-pbo" | "canvas2d" | "none";

export interface VideoAnalysisFrame {
  /** Shared 16×10 RGBA pixel buffer (640 bytes). Do not retain across ticks. */
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly timestampMs: number;
  readonly backend: VideoAnalysisBackend;
}

export interface VideoAnalysisConsumer {
  id: string;
  /** Minimum ms between deliveries to this consumer (e.g. 110ms for Flash Guard, 320ms for SubVision/Ambilight). */
  minIntervalMs: number;
  onFrame: (frame: VideoAnalysisFrame) => void;
  onTainted?: () => void;
}

export interface VideoAnalysisVideoLike {
  paused: boolean;
  readyState: number;
  videoWidth: number;
  videoHeight?: number;
}

export interface VideoAnalysisCanvas2DLike {
  drawImage: (video: VideoAnalysisVideoLike, dx: number, dy: number, dw: number, dh: number) => void;
  getImageData: (sx: number, sy: number, sw: number, sh: number) => { data: ArrayLike<number> };
  canvas?: { width: number; height: number };
}

export interface VideoAnalysisWebGL2Like {
  readonly VERTEX_SHADER: number;
  readonly FRAGMENT_SHADER: number;
  readonly COMPILE_STATUS: number;
  readonly LINK_STATUS: number;
  readonly TEXTURE_2D: number;
  readonly TEXTURE0: number;
  readonly TEXTURE_MIN_FILTER: number;
  readonly TEXTURE_MAG_FILTER: number;
  readonly TEXTURE_WRAP_S: number;
  readonly TEXTURE_WRAP_T: number;
  readonly LINEAR: number;
  readonly CLAMP_TO_EDGE: number;
  readonly RGBA: number;
  readonly UNSIGNED_BYTE: number;
  readonly TRIANGLES: number;
  readonly FRAMEBUFFER: number;
  readonly COLOR_ATTACHMENT0: number;
  readonly PIXEL_PACK_BUFFER: number;
  readonly STREAM_READ: number;
  readonly SYNC_GPU_COMMANDS_COMPLETE: number;
  readonly ALREADY_SIGNALED: number;
  readonly CONDITION_SATISFIED: number;
  createShader: (type: number) => unknown;
  shaderSource: (shader: unknown, source: string) => void;
  compileShader: (shader: unknown) => void;
  getShaderParameter: (shader: unknown, pname: number) => unknown;
  deleteShader: (shader: unknown) => void;
  createProgram: () => unknown;
  attachShader: (program: unknown, shader: unknown) => void;
  linkProgram: (program: unknown) => void;
  getProgramParameter: (program: unknown, pname: number) => unknown;
  deleteProgram: (program: unknown) => void;
  useProgram: (program: unknown) => void;
  createTexture: () => unknown;
  activeTexture: (texture: number) => void;
  bindTexture: (target: number, texture: unknown) => void;
  texParameteri: (target: number, pname: number, param: number) => void;
  texImage2D: (...args: unknown[]) => void;
  deleteTexture: (texture: unknown) => void;
  createFramebuffer: () => unknown;
  bindFramebuffer: (target: number, fb: unknown) => void;
  framebufferTexture2D: (
    target: number,
    attachment: number,
    textarget: number,
    texture: unknown,
    level: number
  ) => void;
  deleteFramebuffer: (fb: unknown) => void;
  createBuffer: () => unknown;
  bindBuffer: (target: number, buffer: unknown) => void;
  bufferData: (target: number, size: number, usage: number) => void;
  getBufferSubData: (target: number, srcByteOffset: number, dstData: ArrayBufferView) => void;
  deleteBuffer: (buffer: unknown) => void;
  viewport: (x: number, y: number, width: number, height: number) => void;
  drawArrays: (mode: number, first: number, count: number) => void;
  readPixels: (
    x: number,
    y: number,
    width: number,
    height: number,
    format: number,
    type: number,
    offset: number
  ) => void;
  fenceSync: (condition: number, flags: number) => unknown;
  clientWaitSync: (sync: unknown, flags: number, timeout: number) => number;
  deleteSync: (sync: unknown) => void;
  flush?: () => void;
  getExtension?: (name: string) => unknown;
  getParameter?: (pname: number) => unknown;
}

export interface VideoAnalysisBusOptions {
  video: VideoAnalysisVideoLike;
  width?: number;
  height?: number;
  /** Optional shared ZenkaiGpuHub to reuse the single WebGL2 context & deduplicate video texture uploads. */
  gpuHub?: ZenkaiGpuHub | null;
  /** Enable 24 Hz ITU-R BT.1702 flash-transition tap cadence (~42ms floor). */
  enable24HzTap?: boolean;
  /** Optional injected WebGL2 context for deterministic Triple-PBO tests. */
  createWebGL2Context?: () => VideoAnalysisWebGL2Like | null;
  /** Optional injected Canvas2D context for deterministic fallback tests. */
  createCanvas2DContext?: () => VideoAnalysisCanvas2DLike | null;
  /** Skip WebGL2 PBO probing and go straight to Canvas2D (e.g., on software GPUs). */
  forceCanvas2D?: boolean;
  nowFn?: () => number;
  setIntervalFn?: (cb: () => void, ms: number) => number;
  clearIntervalFn?: (id: number) => void;
}

export interface VideoAnalysisBus {
  readonly backend: VideoAnalysisBackend;
  readonly width: number;
  readonly height: number;
  subscribe: (consumer: VideoAnalysisConsumer) => () => void;
  isRunning: () => boolean;
  isTainted: () => boolean;
  getSampleCount: () => number;
  /** Manually trigger one analysis tick (primarily for deterministic tests). */
  tick: () => boolean;
  dispose: () => void;
}

const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software|basic render driver|warp/i;
const PBO_COUNT = 3;

const PBO_VERT_SRC = `#version 300 es
out vec2 vUv;
void main() {
  vec2 pos = gl_VertexID == 0 ? vec2(-1.0, -1.0) : (gl_VertexID == 1 ? vec2(3.0, -1.0) : vec2(-1.0, 3.0));
  gl_Position = vec4(pos, 0.0, 1.0);
  vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
}`;

const PBO_FRAG_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uVideo;
out vec4 fragColor;
void main() {
  fragColor = texture(uVideo, vUv);
}`;

/**
 * Zero-allocation 2×2 box downsample from the shared `16×10` RGBA frame
 * into an `8×5` RGBA buffer for low-cost Edge Ambilight.
 */
export function downsampleToEightByFive(
  src16x10: ArrayLike<number>,
  out8x5: Uint8Array,
  srcW = ANALYSIS_BUS_WIDTH,
  srcH = ANALYSIS_BUS_HEIGHT
): Uint8Array {
  if (srcW < 2 || srcH < 2 || src16x10.length < srcW * srcH * 4) {
    out8x5.fill(0);
    return out8x5;
  }
  const dstW = AMBILIGHT_GRID_WIDTH;
  const dstH = AMBILIGHT_GRID_HEIGHT;
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 2, y * 2);
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 2, x * 2);
      const i00 = (sy * srcW + sx) * 4;
      const i10 = (sy * srcW + sx + 1) * 4;
      const i01 = ((sy + 1) * srcW + sx) * 4;
      const i11 = ((sy + 1) * srcW + sx + 1) * 4;
      const dstIdx = (y * dstW + x) * 4;
      out8x5[dstIdx] = ((src16x10[i00] + src16x10[i10] + src16x10[i01] + src16x10[i11]) >> 2) & 0xff;
      out8x5[dstIdx + 1] =
        ((src16x10[i00 + 1] + src16x10[i10 + 1] + src16x10[i01 + 1] + src16x10[i11 + 1]) >> 2) & 0xff;
      out8x5[dstIdx + 2] =
        ((src16x10[i00 + 2] + src16x10[i10 + 2] + src16x10[i01 + 2] + src16x10[i11 + 2]) >> 2) & 0xff;
      out8x5[dstIdx + 3] = 255;
    }
  }
  return out8x5;
}

interface TriplePboPipeline {
  step: (video: VideoAnalysisVideoLike, outRgba: Uint8Array) => boolean;
  dispose: () => void;
}

function createTriplePboPipeline(
  gl: VideoAnalysisWebGL2Like,
  width: number,
  height: number,
  gpuHub?: ZenkaiGpuHub | null
): TriplePboPipeline | null {
  if (
    typeof gl.fenceSync !== "function" ||
    typeof gl.clientWaitSync !== "function" ||
    typeof gl.getBufferSubData !== "function" ||
    typeof gl.createFramebuffer !== "function"
  ) {
    return null;
  }

  // Skip WebGL2 PBO on software rasterizers where Canvas2D is faster
  try {
    const ext = gl.getExtension?.("WEBGL_debug_renderer_info") as {
      UNMASKED_RENDERER_WEBGL?: number;
    } | null;
    if (ext && typeof ext.UNMASKED_RENDERER_WEBGL === "number" && typeof gl.getParameter === "function") {
      const renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "");
      if (SOFTWARE_RENDERER_RE.test(renderer)) {
        return null;
      }
    }
  } catch {
    // ignore debug extension errors
  }

  const compile = (type: number, src: string) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };

  const vert = compile(gl.VERTEX_SHADER, PBO_VERT_SRC);
  const frag = compile(gl.FRAGMENT_SHADER, PBO_FRAG_SRC);
  if (!vert || !frag) {
    if (vert) gl.deleteShader(vert);
    if (frag) gl.deleteShader(frag);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return null;
  }
  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);
  gl.deleteShader(vert);
  gl.deleteShader(frag);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  const makeTex = () => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  };

  const srcTex = makeTex();
  const fboTex = makeTex();
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fboTex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  const byteLen = width * height * 4;
  const pbos: unknown[] = [];
  const syncs: (unknown | null)[] = [];
  for (let i = 0; i < PBO_COUNT; i += 1) {
    const pbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLen, gl.STREAM_READ);
    pbos.push(pbo);
    syncs.push(null);
  }
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);

  let writeIdx = 0;

  return {
    step(video: VideoAnalysisVideoLike, outRgba: Uint8Array): boolean {
      let frameReady = false;

      // 1. Non-blocking poll on the oldest in-flight PBO (0ns wait!)
      const readIdx = (writeIdx + 1) % PBO_COUNT;
      const readSync = syncs[readIdx];
      if (readSync !== null) {
        const status = gl.clientWaitSync(readSync, 0, 0);
        if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbos[readIdx]);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, outRgba);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          gl.deleteSync(readSync);
          syncs[readIdx] = null;
          frameReady = true;
        }
      }

      // 2. Upload current video frame (deduplicated via ZenkaiGpuHub when attached to this exact GL context) & kick async DMA readPixels
      if (syncs[writeIdx] === null) {
        const sharedTex =
          gpuHub && gpuHub.getSharedContext() === (gl as unknown as ZenkaiSharedGlLike)
            ? gpuHub.ensureVideoTexture(video as ZenkaiGpuVideoLike)
            : null;
        gl.activeTexture(gl.TEXTURE0);
        if (sharedTex) {
          gl.bindTexture(gl.TEXTURE_2D, sharedTex.texture);
        } else {
          gl.bindTexture(gl.TEXTURE_2D, srcTex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        }

        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.viewport(0, 0, width, height);
        gl.useProgram(program);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbos[writeIdx]);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);

        syncs[writeIdx] = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush?.();
        writeIdx = (writeIdx + 1) % PBO_COUNT;
      }

      return frameReady;
    },
    dispose() {
      for (let i = 0; i < PBO_COUNT; i += 1) {
        if (syncs[i] !== null) {
          try {
            gl.deleteSync(syncs[i]);
          } catch {
            // ignore
          }
          syncs[i] = null;
        }
        try {
          gl.deleteBuffer(pbos[i]);
        } catch {
          // ignore
        }
      }
      try {
        gl.deleteFramebuffer(fbo);
        gl.deleteTexture(srcTex);
        gl.deleteTexture(fboTex);
        gl.deleteProgram(program);
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Creates a single unified low-res video analysis bus (WebGL2 Triple-PBO async
 * readback with single shared Canvas2D fallback) that drives Flash Guard,
 * Hysteresis Subtitle Vision, and 8×5 Edge Ambilight with 0 MB/s idle waste.
 */
export function createVideoAnalysisBus(options: VideoAnalysisBusOptions): VideoAnalysisBus {
  const {
    video,
    width = ANALYSIS_BUS_WIDTH,
    height = ANALYSIS_BUS_HEIGHT,
    gpuHub = null,
    enable24HzTap = false,
    createWebGL2Context,
    createCanvas2DContext,
    forceCanvas2D = false,
    nowFn = () => Date.now(),
    setIntervalFn = (cb, ms) => window.setInterval(cb, ms),
    clearIntervalFn = (id) => window.clearInterval(id),
  } = options;

  let ownedCanvas: { width: number; height: number } | null = null;
  let ownedSharedGl: ZenkaiSharedGlLike | null = null;
  let pboPipeline: TriplePboPipeline | null = null;
  let ctx2d: VideoAnalysisCanvas2DLike | null = null;
  let backend: VideoAnalysisBackend = "none";

  // Attempt Tier A: WebGL2 Triple-PBO async non-blocking readback (preferring shared ZenkaiGpuHub context)
  if (!forceCanvas2D) {
    try {
      let gl: VideoAnalysisWebGL2Like | null = null;
      const hubGl = gpuHub?.getSharedContext() as unknown as VideoAnalysisWebGL2Like | null;
      if (hubGl) {
        gl = hubGl;
      } else if (createWebGL2Context) {
        gl = createWebGL2Context();
      } else if (!createCanvas2DContext && typeof document !== "undefined") {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        gl = canvas.getContext("webgl2", {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          powerPreference: "low-power",
          preserveDrawingBuffer: false,
        }) as unknown as VideoAnalysisWebGL2Like | null;
        if (gl) {
          ownedCanvas = canvas;
          ownedSharedGl = gl as unknown as ZenkaiSharedGlLike;
          gpuHub?.attachSharedContext(ownedSharedGl, canvas);
        } else {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
      if (gl) {
        pboPipeline = createTriplePboPipeline(gl, width, height, gpuHub);
        if (pboPipeline) {
          backend = "webgl2-pbo";
        } else if (ownedCanvas) {
          ownedCanvas.width = 0;
          ownedCanvas.height = 0;
          ownedCanvas = null;
        }
      }
    } catch {
      pboPipeline = null;
    }
  }

  // Fallback Tier B: single shared throttled Canvas2D (`16×10`)
  if (!pboPipeline) {
    try {
      if (createCanvas2DContext) {
        ctx2d = createCanvas2DContext();
      } else if (typeof document !== "undefined") {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        ctx2d = canvas.getContext("2d", {
          willReadFrequently: true,
        }) as unknown as VideoAnalysisCanvas2DLike | null;
        if (ctx2d) {
          ownedCanvas = canvas;
        } else {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
      if (ctx2d) {
        backend = "canvas2d";
      }
    } catch {
      ctx2d = null;
      backend = "none";
    }
  }

  const rgbaBuffer = new Uint8Array(width * height * 4);
  const consumers = new Map<string, { consumer: VideoAnalysisConsumer; lastDeliveredAt: number }>();

  let intervalId: number | null = null;
  let currentIntervalMs = 0;
  let disposed = false;
  let tainted = false;
  let sampleCount = 0;

  const stopTimer = () => {
    if (intervalId !== null) {
      clearIntervalFn(intervalId);
      intervalId = null;
      currentIntervalMs = 0;
    }
  };

  const unsubHubConsumer = gpuHub
    ? gpuHub.registerConsumer({
        id: "video-analysis-bus",
        role: "analysis",
      })
    : null;

  const computeFastestIntervalMs = (): number => {
    let minMs = Infinity;
    consumers.forEach(({ consumer }) => {
      if (consumer.minIntervalMs < minMs) {
        minMs = consumer.minIntervalMs;
      }
    });
    if (!Number.isFinite(minMs)) return 0;
    // Throttle synchronous Tier B Canvas2D readback to <= 2 Hz (500ms) so it cannot stall the compositor
    if (backend === "canvas2d") {
      return Math.max(500, Math.round(minMs));
    }
    const minFloor = enable24HzTap ? BT1702_24HZ_INTERVAL_MS : 80;
    return Math.max(minFloor, Math.round(minMs));
  };

  const syncTimer = () => {
    if (disposed || tainted || backend === "none" || consumers.size === 0) {
      stopTimer();
      return;
    }
    const desired = computeFastestIntervalMs();
    if (desired <= 0) {
      stopTimer();
      return;
    }
    if (intervalId !== null && currentIntervalMs === desired) {
      return;
    }
    stopTimer();
    currentIntervalMs = desired;
    intervalId = setIntervalFn(() => {
      tick();
    }, desired);
  };

  const handleTaint = () => {
    if (tainted) return;
    tainted = true;
    stopTimer();
    consumers.forEach(({ consumer }) => {
      try {
        consumer.onTainted?.();
      } catch {
        // isolate consumer errors
      }
    });
  };

  const tick = (): boolean => {
    if (
      disposed ||
      tainted ||
      backend === "none" ||
      consumers.size === 0 ||
      (typeof document !== "undefined" && document.hidden) ||
      video.paused ||
      video.readyState < 2 ||
      video.videoWidth <= 0
    ) {
      return false;
    }

    try {
      let frameReady = false;
      if (pboPipeline) {
        frameReady = pboPipeline.step(video, rgbaBuffer);
      } else if (ctx2d) {
        ctx2d.drawImage(video, 0, 0, width, height);
        const img = ctx2d.getImageData(0, 0, width, height);
        const src = img.data;
        const len = Math.min(rgbaBuffer.length, src.length);
        for (let i = 0; i < len; i += 1) {
          rgbaBuffer[i] = src[i] || 0;
        }
        frameReady = len > 0;
      }

      if (!frameReady) return false;

      sampleCount += 1;
      const nowMs = nowFn();
      const frame: VideoAnalysisFrame = {
        rgba: rgbaBuffer,
        width,
        height,
        timestampMs: nowMs,
        backend,
      };

      // Broadcast to ZenkaiGpuHub 24 Hz BT.1702 tap listeners with zero extra readbacks
      gpuHub?.publishAnalysisFrame({
        rgba: rgbaBuffer,
        width,
        height,
        timestampMs: nowMs,
        frameKey: `${width}x${height}@${nowMs}`,
      });

      consumers.forEach((entry) => {
        if (nowMs - entry.lastDeliveredAt >= entry.consumer.minIntervalMs) {
          entry.lastDeliveredAt = nowMs;
          try {
            entry.consumer.onFrame(frame);
          } catch {
            // isolate consumer errors
          }
        }
      });

      return true;
    } catch {
      handleTaint();
      return false;
    }
  };

  const subscribe = (consumer: VideoAnalysisConsumer): (() => void) => {
    if (disposed || tainted) {
      if (tainted) consumer.onTainted?.();
      return () => {};
    }
    consumers.set(consumer.id, { consumer, lastDeliveredAt: -Infinity });
    syncTimer();
    return () => {
      consumers.delete(consumer.id);
      syncTimer();
    };
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubHubConsumer?.();
    stopTimer();
    consumers.clear();
    if (pboPipeline) {
      pboPipeline.dispose();
      pboPipeline = null;
    }
    if (ownedSharedGl) {
      gpuHub?.detachSharedContext?.(ownedSharedGl);
      ownedSharedGl = null;
    }
    const canvas = ownedCanvas ?? ctx2d?.canvas ?? null;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    ownedCanvas = null;
    ctx2d = null;
  };

  return {
    get backend() {
      return backend;
    },
    width,
    height,
    subscribe,
    isRunning: () => intervalId !== null,
    isTainted: () => tainted,
    getSampleCount: () => sampleCount,
    tick,
    dispose,
  };
}
