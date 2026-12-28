import test from "node:test";
import assert from "node:assert/strict";
import {
  AMBILIGHT_GRID_BYTE_LENGTH,
  ANALYSIS_BUS_BYTE_LENGTH,
  ANALYSIS_BUS_HEIGHT,
  ANALYSIS_BUS_WIDTH,
  createVideoAnalysisBus,
  downsampleToEightByFive,
  type VideoAnalysisWebGL2Like,
} from "../../src/lib/videoAnalysisBus";
import {
  attachVideoAnalysisConsumers,
  computeEightByFiveEdgeColors,
  type AmbientGlowElementLike,
} from "../../src/lib/ambientSampler";

function createSolidRgba(r: number, g: number, b: number, len = ANALYSIS_BUS_BYTE_LENGTH): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 4) {
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = 255;
  }
  return out;
}

function createMockTriplePboGl(frameProvider: () => Uint8Array) {
  const calls = {
    readPixels: 0,
    getBufferSubData: 0,
    fenceSync: 0,
    deleteSync: 0,
    deleteBuffer: 0,
  };
  let nextSyncId = 1;

  const gl: VideoAnalysisWebGL2Like = {
    VERTEX_SHADER: 35633,
    FRAGMENT_SHADER: 35632,
    COMPILE_STATUS: 35713,
    LINK_STATUS: 35714,
    TEXTURE_2D: 3553,
    TEXTURE0: 33984,
    TEXTURE_MIN_FILTER: 10241,
    TEXTURE_MAG_FILTER: 10240,
    TEXTURE_WRAP_S: 10242,
    TEXTURE_WRAP_T: 10243,
    LINEAR: 9729,
    CLAMP_TO_EDGE: 33071,
    RGBA: 6408,
    UNSIGNED_BYTE: 5121,
    TRIANGLES: 4,
    FRAMEBUFFER: 36160,
    COLOR_ATTACHMENT0: 36064,
    PIXEL_PACK_BUFFER: 35051,
    STREAM_READ: 35041,
    SYNC_GPU_COMMANDS_COMPLETE: 37143,
    ALREADY_SIGNALED: 37146,
    CONDITION_SATISFIED: 37148,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    deleteProgram: () => {},
    useProgram: () => {},
    createTexture: () => ({}),
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texImage2D: () => {},
    deleteTexture: () => {},
    createFramebuffer: () => ({}),
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    deleteFramebuffer: () => {},
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    getBufferSubData: (_target, _offset, dst) => {
      calls.getBufferSubData += 1;
      const src = frameProvider();
      if (dst instanceof Uint8Array) {
        dst.set(src.subarray(0, dst.length));
      }
    },
    deleteBuffer: () => {
      calls.deleteBuffer += 1;
    },
    viewport: () => {},
    drawArrays: () => {},
    readPixels: () => {
      calls.readPixels += 1;
    },
    fenceSync: () => {
      calls.fenceSync += 1;
      return { id: nextSyncId++ };
    },
    clientWaitSync: () => 37146, // ALREADY_SIGNALED
    deleteSync: () => {
      calls.deleteSync += 1;
    },
    flush: () => {},
  };

  return { gl, calls };
}

test("WebGL2 Triple-PBO videoAnalysisBus performs async non-blocking readback and cleans up 3 PBOs on dispose", () => {
  let now = 1000;
  let clearedId = 0;
  const mock = createMockTriplePboGl(() => createSolidRgba(200, 100, 50));

  const bus = createVideoAnalysisBus({
    video: { paused: false, readyState: 4, videoWidth: 1280, videoHeight: 720 },
    createWebGL2Context: () => mock.gl,
    nowFn: () => now,
    setIntervalFn: () => 77,
    clearIntervalFn: (id) => {
      clearedId = id;
    },
  });

  assert.equal(bus.backend, "webgl2-pbo");
  assert.equal(bus.width, ANALYSIS_BUS_WIDTH);
  assert.equal(bus.height, ANALYSIS_BUS_HEIGHT);
  // No consumers yet -> idle (timer not running!)
  assert.equal(bus.isRunning(), false);

  let receivedFrames = 0;
  const unsub = bus.subscribe({
    id: "test-consumer",
    minIntervalMs: 100,
    onFrame: (frame) => {
      receivedFrames += 1;
      assert.equal(frame.backend, "webgl2-pbo");
      assert.equal(frame.rgba[0], 200);
      assert.equal(frame.rgba[1], 100);
      assert.equal(frame.rgba[2], 50);
    },
  });

  assert.equal(bus.isRunning(), true);
  // First 2 ticks prime the 3-slot PBO ring; 3rd tick delivers the completed async PBO frame
  bus.tick();
  now += 120;
  bus.tick();
  now += 120;
  const delivered = bus.tick();
  assert.equal(delivered, true);
  assert.equal(receivedFrames, 1);
  assert.ok(mock.calls.readPixels >= 3);
  assert.equal(mock.calls.getBufferSubData, 1);

  // Unsubscribing all consumers immediately shuts down the timer (0 MB/s idle!)
  unsub();
  assert.equal(bus.isRunning(), false);
  assert.equal(clearedId, 77);
  assert.equal(bus.tick(), false);

  bus.dispose();
  assert.equal(mock.calls.deleteBuffer, 3);
});

test("unified videoAnalysisBus feeds Flash Guard + Hysteresis Subtitle Vision + 8x5 Edge Ambilight from a SINGLE readback", () => {
  let now = 0;
  let frameIdx = 0;
  let getImageDataCalls = 0;
  const glowEl: AmbientGlowElementLike = { style: { background: "", opacity: "0" } };
  const flashValues: number[] = [];
  const subVisionUpdates: string[] = [];

  // Alternate dark / bright frames to trigger ITU-R BT.1702 Flash Guard (> 3 flashes/sec)
  const frames = [
    createSolidRgba(10, 10, 10),
    createSolidRgba(245, 245, 245),
    createSolidRgba(10, 10, 10),
    createSolidRgba(245, 245, 245),
    createSolidRgba(10, 10, 10),
    createSolidRgba(245, 245, 245),
    createSolidRgba(10, 10, 10),
    createSolidRgba(245, 245, 245),
    createSolidRgba(10, 10, 10),
    createSolidRgba(245, 245, 245),
  ];

  const bus = createVideoAnalysisBus({
    video: { paused: false, readyState: 4, videoWidth: 1280, videoHeight: 720 },
    forceCanvas2D: true,
    createCanvas2DContext: () => ({
      drawImage: () => {},
      getImageData: () => {
        getImageDataCalls += 1;
        return { data: frames[frameIdx % frames.length] };
      },
    }),
    nowFn: () => now,
    setIntervalFn: () => 55,
    clearIntervalFn: () => {},
  });

  assert.equal(bus.backend, "canvas2d");

  const detach = attachVideoAnalysisConsumers(bus, {
    getGlowElement: () => glowEl,
    fourZone: true,
    flashGuard: true,
    adaptiveSubtitles: true,
    onFlashAttenuation: (a) => flashValues.push(a),
    onSubtitleVision: (v) => subVisionUpdates.push(v.contrastMode),
    flashIntervalMs: 90,
    subVisionIntervalMs: 300,
    ambilightIntervalMs: 300,
  });

  assert.equal(bus.isRunning(), true);

  for (let i = 0; i < 10; i += 1) {
    frameIdx = i;
    now += 100;
    bus.tick();
  }

  // Strictly 1 readback per tick (10 ticks = 10 getImageData calls, NOT 30 across 3 features!)
  assert.equal(getImageDataCalls, 10);
  assert.ok(flashValues.some((v) => v > 0), "Flash Guard should trigger attenuation on rapid dark/bright flashes");
  assert.ok(subVisionUpdates.length >= 2, "Subtitle Vision consumer should receive frames");
  assert.ok(glowEl.style.background.includes("radial-gradient"), "8x5 Edge Ambilight should paint glow element");
  assert.equal(glowEl.style.opacity, "0.42");

  // Idle shutdown on detach
  detach();
  assert.equal(bus.isRunning(), false);
  const callsBeforeIdle = getImageDataCalls;
  assert.equal(bus.tick(), false);
  assert.equal(getImageDataCalls, callsBeforeIdle);

  bus.dispose();
});

test("videoAnalysisBus halts immediately on paused video or CORS SecurityError and downsampleToEightByFive computes 8x5 grid", () => {
  const video = { paused: true, readyState: 4, videoWidth: 1280, videoHeight: 720 };
  let drawCalls = 0;
  let taintedCount = 0;

  const bus = createVideoAnalysisBus({
    video,
    forceCanvas2D: true,
    createCanvas2DContext: () => ({
      drawImage: () => {
        drawCalls += 1;
      },
      getImageData: () => {
        throw new DOMException("Cross-origin video", "SecurityError");
      },
    }),
    setIntervalFn: () => 88,
    clearIntervalFn: () => {},
  });

  bus.subscribe({
    id: "c1",
    minIntervalMs: 100,
    onFrame: () => {},
    onTainted: () => {
      taintedCount += 1;
    },
  });

  // Paused -> 0 draws (0 MB/s idle)
  assert.equal(bus.tick(), false);
  assert.equal(drawCalls, 0);

  // Unpause -> SecurityError latches tainted, stops bus, notifies once
  video.paused = false;
  assert.equal(bus.tick(), false);
  assert.equal(bus.isTainted(), true);
  assert.equal(bus.isRunning(), false);
  assert.equal(taintedCount, 1);

  // Further ticks are complete no-ops
  assert.equal(bus.tick(), false);
  assert.equal(drawCalls, 1);
  bus.dispose();

  // Verify 16x10 -> 8x5 downsampling + edge colors
  const src16x10 = createSolidRgba(120, 180, 240);
  const out8x5 = new Uint8Array(AMBILIGHT_GRID_BYTE_LENGTH);
  downsampleToEightByFive(src16x10, out8x5);
  assert.equal(out8x5[0], 120);
  assert.equal(out8x5[1], 180);
  assert.equal(out8x5[2], 240);
  const zones = computeEightByFiveEdgeColors(src16x10, ANALYSIS_BUS_WIDTH, ANALYSIS_BUS_HEIGHT, out8x5);
  assert.deepEqual(zones.center, { r: 120, g: 180, b: 240 });
});
