// ─────────────────────────────────────────────────────────────
//  Shared 1/8-Res Video Backdrop Engine for Player HUD
//
//  Renders a single shared 160×90 blurred video backdrop canvas
//  behind simultaneous player glass HUD pills (top bar, Flash Guard,
//  Stats, Watch Party, .liquid-subtitle-glass, Skip Intro, Timeline
//  tooltips, PlayerMenus):
//    - Hardware GPU: WebGL2 Dual-Kawase (160×90 -> 80×45 -> 160×90) @ 24Hz rVFC
//    - Software GPU / SwiftShader / Chrome 64-87: Canvas2D 1/8-res @ 24Hz rVFC
//    - Idle HUD (controlsVisible === false): display: none (0.00ms CPU)
//    - CORS / Tainted Video: catches SecurityError, removes data-kawase-active,
//      and cleanly falls back to CSS backdrop-filter with 0 uncaught errors.
// ─────────────────────────────────────────────────────────────

import { probeWebGlCapabilities } from "./graphicsTier";
import {
  getSharedZenkaiGpuHub,
  type GpuPacingMode,
  type ZenkaiGpuHub,
} from "./zenkaiGpuHub";

export type BackdropEngineMode = "webgl2-kawase" | "canvas2d" | "fallback";

export interface PlayerBackdropController {
  mode: BackdropEngineMode;
  setActive: (active: boolean) => void;
  setPacingMode?: (mode: GpuPacingMode) => void;
  dispose: () => void;
}

const TARGET_W = 160;
const TARGET_H = 90;
const HALF_W = 80;
const HALF_H = 45;
const FRAME_INTERVAL_MS = 1000 / 24;

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number) => void) => number;
  cancelVideoFrameCallback?: (id: number) => void;
};

const VERT_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAG_DOWN_SRC = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform vec2 u_halfpixel;
in vec2 v_uv;
out vec4 outColor;
void main() {
  vec4 sum = texture(u_tex, v_uv) * 4.0;
  sum += texture(u_tex, v_uv - u_halfpixel.xy);
  sum += texture(u_tex, v_uv + u_halfpixel.xy);
  sum += texture(u_tex, v_uv + vec2(u_halfpixel.x, -u_halfpixel.y));
  sum += texture(u_tex, v_uv - vec2(u_halfpixel.x, -u_halfpixel.y));
  outColor = sum / 8.0;
}`;

const FRAG_UP_SRC = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform vec2 u_halfpixel;
in vec2 v_uv;
out vec4 outColor;
void main() {
  vec4 sum = texture(u_tex, v_uv + vec2(-u_halfpixel.x * 2.0, 0.0));
  sum += texture(u_tex, v_uv + vec2(-u_halfpixel.x, u_halfpixel.y)) * 2.0;
  sum += texture(u_tex, v_uv + vec2(0.0, u_halfpixel.y * 2.0));
  sum += texture(u_tex, v_uv + vec2(u_halfpixel.x, u_halfpixel.y)) * 2.0;
  sum += texture(u_tex, v_uv + vec2(u_halfpixel.x * 2.0, 0.0));
  sum += texture(u_tex, v_uv + vec2(u_halfpixel.x, -u_halfpixel.y)) * 2.0;
  sum += texture(u_tex, v_uv + vec2(0.0, -u_halfpixel.y * 2.0));
  sum += texture(u_tex, v_uv + vec2(-u_halfpixel.x, -u_halfpixel.y)) * 2.0;
  vec3 c = (sum / 12.0).rgb;
  // W3C saturate(1.35) * brightness(0.78) to match player glass pills
  float luma = dot(c, vec3(0.213, 0.715, 0.072));
  c = mix(vec3(luma), c, 1.35) * 0.78;
  outColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vert: WebGLShader,
  fragSrc: string
): WebGLProgram | null {
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  if (!frag) return null;
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(frag);
    return null;
  }
  gl.attachShader(prog, vert);
  gl.attachShader(prog, frag);
  gl.linkProgram(prog);
  gl.deleteShader(frag);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

interface WebGl2KawasePipeline {
  draw: (video: HTMLVideoElement) => void;
  dispose: () => void;
}

function createWebGl2KawasePipeline(canvas: HTMLCanvasElement): WebGl2KawasePipeline | null {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: "low-power",
  });
  if (!gl) return null;

  const vert = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
  if (!vert) return null;
  const downProg = linkProgram(gl, vert, FRAG_DOWN_SRC);
  const upProg = linkProgram(gl, vert, FRAG_UP_SRC);
  gl.deleteShader(vert);
  if (!downProg || !upProg) {
    if (downProg) gl.deleteProgram(downProg);
    if (upProg) gl.deleteProgram(upProg);
    return null;
  }

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW
  );

  const createTex = (w: number, h: number) => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    return tex;
  };

  const srcTex = createTex(TARGET_W, TARGET_H);
  const halfTex = createTex(HALF_W, HALF_H);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, halfTex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  const downPosLoc = gl.getAttribLocation(downProg, "a_pos");
  const downHalfLoc = gl.getUniformLocation(downProg, "u_halfpixel");
  const upPosLoc = gl.getAttribLocation(upProg, "a_pos");
  const upHalfLoc = gl.getUniformLocation(upProg, "u_halfpixel");

  return {
    draw(video: HTMLVideoElement) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

      // Pass 1: 160×90 -> 80×45 downsample
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, HALF_W, HALF_H);
      gl.useProgram(downProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.enableVertexAttribArray(downPosLoc);
      gl.vertexAttribPointer(downPosLoc, 2, gl.FLOAT, false, 0, 0);
      gl.uniform2f(downHalfLoc, 1 / TARGET_W, 1 / TARGET_H);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // Pass 2: 80×45 -> 160×90 upsample to canvas
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, TARGET_W, TARGET_H);
      gl.bindTexture(gl.TEXTURE_2D, halfTex);
      gl.useProgram(upProg);
      gl.enableVertexAttribArray(upPosLoc);
      gl.vertexAttribPointer(upPosLoc, 2, gl.FLOAT, false, 0, 0);
      gl.uniform2f(upHalfLoc, 0.5 / HALF_W, 0.5 / HALF_H);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose() {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(srcTex);
      gl.deleteTexture(halfTex);
      gl.deleteBuffer(quad);
      gl.deleteProgram(downProg);
      gl.deleteProgram(upProg);
      try {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Selects whether WebGL2 Dual-Kawase or Canvas2D 1/8-res should be used.
 * Software GPUs (SwiftShader/llvmpipe) and older WebViews without WebGL2 use Canvas2D.
 */
export function selectPlayerBackdropMode(): BackdropEngineMode {
  const gpu = probeWebGlCapabilities();
  if (gpu && gpu.hasWebGl2 && !gpu.softwareRenderer) {
    return "webgl2-kawase";
  }
  return "canvas2d";
}

export function createPlayerVideoBackdrop(params: {
  container: HTMLElement;
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  gpuHub?: ZenkaiGpuHub;
}): PlayerBackdropController {
  const { container, video, canvas } = params;
  const gpuHub = params.gpuHub ?? getSharedZenkaiGpuHub();
  canvas.width = TARGET_W;
  canvas.height = TARGET_H;

  let mode: BackdropEngineMode = selectPlayerBackdropMode();
  let webgl: WebGl2KawasePipeline | null = null;
  let ctx2d: CanvasRenderingContext2D | null = null;

  if (mode === "webgl2-kawase") {
    webgl = createWebGl2KawasePipeline(canvas);
    if (!webgl) {
      mode = "canvas2d";
    }
  }
  if (mode === "canvas2d") {
    ctx2d = canvas.getContext("2d", { alpha: false });
    if (!ctx2d) {
      mode = "fallback";
    }
  }

  let active = false;
  let disposed = false;
  let tainted = false;
  let corsCheckedSrc = "";
  let lastDrawMs = 0;
  let rafId = 0;
  let rvfcId = 0;
  let pacingMode: GpuPacingMode = gpuHub.pacing.getMode();

  const videoRVFC = video as VideoWithRVFC;
  const hasRVFC = typeof videoRVFC.requestVideoFrameCallback === "function";

  const cancelPending = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (rvfcId && typeof videoRVFC.cancelVideoFrameCallback === "function") {
      try {
        videoRVFC.cancelVideoFrameCallback(rvfcId);
      } catch {
        // ignore
      }
      rvfcId = 0;
    }
  };

  const triggerCorsFallback = () => {
    tainted = true;
    mode = "fallback";
    cancelPending();
    canvas.style.display = "none";
    delete container.dataset.kawaseActive;
    delete container.dataset.kawaseMode;
  };

  const isEffectivelyHidden = () =>
    (typeof document !== "undefined" && document.hidden) ||
    canvas.style.display === "none" ||
    canvas.style.opacity === "0";

  const renderFrame = (now: number) => {
    if (disposed || !active || tainted || mode === "fallback") return;
    if (isEffectivelyHidden()) {
      cancelPending();
      return;
    }
    // 120Hz Liquid Glass Pacing: pause backdrop GPU draws while DEFERRED
    if (pacingMode === "DEFERRED") {
      if (!video.paused && !video.ended) {
        scheduleNext();
      }
      return;
    }
    const effectiveIntervalMs = pacingMode === "PACED" ? FRAME_INTERVAL_MS * 2 : FRAME_INTERVAL_MS;
    if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
      if (now - lastDrawMs >= effectiveIntervalMs) {
        lastDrawMs = now;
        try {
          if (webgl) {
            webgl.draw(video);
          } else if (ctx2d) {
            ctx2d.filter = "blur(4px) saturate(1.35) brightness(0.78)";
            ctx2d.drawImage(video, 0, 0, TARGET_W, TARGET_H);
            const srcKey = video.currentSrc || video.src || "live";
            if (corsCheckedSrc !== srcKey) {
              // Probe for CORS taint once per source
              ctx2d.getImageData(0, 0, 1, 1);
              corsCheckedSrc = srcKey;
            }
          }
          if (container.dataset.kawaseActive !== "true") {
            container.dataset.kawaseActive = "true";
            container.dataset.kawaseMode = mode;
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === "SecurityError") {
            triggerCorsFallback();
            return;
          }
          // Any WebGL/canvas security error also triggers clean CSS fallback
          triggerCorsFallback();
          return;
        }
      }
    }
    // When paused/ended, stop spinning rAF after painting the single current frame (0 MB/s idle!)
    if (video.paused || video.ended) {
      return;
    }
    scheduleNext();
  };

  const scheduleNext = () => {
    if (disposed || !active || tainted || mode === "fallback" || isEffectivelyHidden()) return;
    if (video.paused || video.ended) return;
    if (hasRVFC) {
      rvfcId = videoRVFC.requestVideoFrameCallback!((now) => {
        rvfcId = 0;
        renderFrame(now);
      });
    } else {
      rafId = requestAnimationFrame((now) => {
        rafId = 0;
        renderFrame(now);
      });
    }
  };

  const handleVideoResume = () => {
    if (!disposed && active && !tainted && mode !== "fallback" && !isEffectivelyHidden()) {
      lastDrawMs = 0;
      renderFrame(performance.now());
    }
  };
  const handleVisibilityChange = () => {
    if (typeof document !== "undefined" && document.hidden) {
      cancelPending();
    } else if (!disposed && active && !tainted && mode !== "fallback") {
      lastDrawMs = 0;
      renderFrame(performance.now());
    }
  };
  video.addEventListener?.("play", handleVideoResume);
  video.addEventListener?.("seeked", handleVideoResume);
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  const unsubHub = gpuHub.registerConsumer({
    id: "player-video-backdrop",
    role: "backdrop",
    onPacingChange: (snap) => {
      const prev = pacingMode;
      pacingMode = snap.mode;
      if (prev === "DEFERRED" && snap.mode !== "DEFERRED" && active && !disposed) {
        lastDrawMs = 0;
        renderFrame(performance.now());
      }
    },
  });

  const setActive = (nextActive: boolean) => {
    if (disposed || tainted || mode === "fallback") {
      canvas.style.display = "none";
      delete container.dataset.kawaseActive;
      return;
    }
    active = nextActive;
    if (!active) {
      cancelPending();
      canvas.style.display = "none";
      delete container.dataset.kawaseActive;
      return;
    }
    canvas.style.display = "block";
    lastDrawMs = 0;
    renderFrame(performance.now());
  };

  const setPacingMode = (nextMode: GpuPacingMode) => {
    const prev = pacingMode;
    pacingMode = nextMode;
    if (prev === "DEFERRED" && nextMode !== "DEFERRED" && active && !disposed) {
      lastDrawMs = 0;
      renderFrame(performance.now());
    }
  };

  const dispose = () => {
    disposed = true;
    active = false;
    unsubHub();
    cancelPending();
    video.removeEventListener?.("play", handleVideoResume);
    video.removeEventListener?.("seeked", handleVideoResume);
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    canvas.style.display = "none";
    delete container.dataset.kawaseActive;
    delete container.dataset.kawaseMode;
    webgl?.dispose();
    webgl = null;
    ctx2d = null;
  };

  return {
    get mode() {
      return mode;
    },
    setActive,
    setPacingMode,
    dispose,
  };
}
