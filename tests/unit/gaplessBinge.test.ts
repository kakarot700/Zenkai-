import test from "node:test";
import assert from "node:assert/strict";
import {
  createGaplessBingeController,
  resolveGaplessNextEpisodeSpec,
  type BingeVideoElement,
  type GaplessBingeEvent,
} from "../../src/lib/gaplessBinge";
import type { AudioMasteringSettings } from "../../src/lib/audioMastering";

interface FakeVideo extends BingeVideoElement {
  _readyState: number;
  _paused: boolean;
  _ended: boolean;
  _events: Map<string, Set<EventListenerOrEventListenerObject>>;
  _ops: string[];
  _failPlay: boolean;
  _failPip: boolean;
  _failFullscreen: boolean;
  emit: (type: string) => void;
  setReadyState: (rs: number) => void;
  requestFullscreen?: () => Promise<void>;
}

function makeFakeVideo(name: string, options?: { readyState?: number; paused?: boolean }): FakeVideo {
  const events = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const ops: string[] = [];

  const video: FakeVideo = {
    src: "",
    preload: "metadata",
    currentTime: 0,
    duration: 1440,
    _readyState: options?.readyState ?? 0,
    _paused: options?.paused ?? true,
    _ended: false,
    _events: events,
    _ops: ops,
    _failPlay: false,
    _failPip: false,
    _failFullscreen: false,
    get readyState() {
      return this._readyState;
    },
    get paused() {
      return this._paused;
    },
    get ended() {
      return this._ended;
    },
    playbackRate: 1,
    volume: 1,
    muted: false,
    style: {
      opacity: "1",
      zIndex: "1",
      pointerEvents: "auto",
      transition: "",
    },
    async play() {
      ops.push(`${name}:play`);
      if (this._failPlay) throw new Error("NotAllowedError");
      this._paused = false;
    },
    pause() {
      ops.push(`${name}:pause`);
      this._paused = true;
    },
    load() {
      ops.push(`${name}:load`);
    },
    addEventListener(type, listener) {
      let set = events.get(type);
      if (!set) {
        set = new Set();
        events.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      events.get(type)?.delete(listener);
    },
    removeAttribute(attr: string) {
      if (attr === "src") this.src = "";
    },
    async requestPictureInPicture() {
      ops.push(`${name}:requestPiP`);
      if (this._failPip) throw new Error("NotAllowedError");
    },
    async requestFullscreen() {
      ops.push(`${name}:requestFullscreen`);
      if (this._failFullscreen) throw new Error("NotAllowedError");
    },
    emit(type: string) {
      const set = events.get(type);
      if (!set) return;
      for (const listener of Array.from(set)) {
        if (typeof listener === "function") {
          listener({ type } as Event);
        } else {
          listener.handleEvent({ type } as Event);
        }
      }
    },
    setReadyState(rs: number) {
      this._readyState = rs;
    },
  };

  return video;
}

test("FSM transitions: idle -> prewarming -> ready -> swapping -> swapped across multiple swaps", async () => {
  const slotA = makeFakeVideo("A", { readyState: 4, paused: false });
  const slotB = makeFakeVideo("B", { readyState: 0, paused: true });
  const events: GaplessBingeEvent[] = [];

  const controller = createGaplessBingeController({
    slotA,
    slotB,
    attachSource: async (video, source) => {
      video.src = source.url;
      queueMicrotask(() => {
        (video as FakeVideo).setReadyState(3);
        (video as FakeVideo).emit("canplay");
      });
    },
  });

  const unsubscribe = controller.subscribe((ev) => events.push(ev));

  assert.equal(controller.getState(), "idle");
  assert.equal(controller.getActiveSlot(), "A");
  assert.equal(controller.getStandbySlot(), "B");
  assert.equal(slotA.style?.opacity, "1");
  assert.equal(slotB.style?.opacity, "0");

  // Pre-warm episode 2 on slot B
  const ready = await controller.prewarm({
    episodeKey: "anime:ep2",
    url: "https://cdn.example.com/ep2.m3u8",
  });
  assert.equal(ready, true);
  assert.equal(controller.getState(), "ready");
  assert.equal(slotB.muted, true); // muted while prewarming

  // Swap to slot B
  const swap1 = await controller.swap();
  assert.equal(swap1.swapped, true);
  assert.equal(swap1.previousSlot, "A");
  assert.equal(swap1.activeSlot, "B");
  assert.equal(swap1.episodeKey, "anime:ep2");
  assert.equal(controller.getState(), "swapped");
  assert.equal(controller.getActiveSlot(), "B");
  assert.equal(controller.getActiveVideo(), slotB);
  assert.equal(slotB.style?.opacity, "1");
  assert.equal(slotA.style?.opacity, "0");
  assert.equal(slotA.paused, true);

  // Second consecutive binge swap: prewarm ep3 on slot A (now standby) and swap back
  const ready2 = await controller.prewarm({
    episodeKey: "anime:ep3",
    url: "https://cdn.example.com/ep3.m3u8",
  });
  assert.equal(ready2, true);
  const swap2 = await controller.swap();
  assert.equal(swap2.previousSlot, "B");
  assert.equal(swap2.activeSlot, "A");
  assert.equal(controller.getActiveSlot(), "A");

  const stateOrder = events
    .filter((e) => e.type === "statechange")
    .map((e) => e.state);
  assert.deepEqual(stateOrder, [
    "prewarming",
    "ready",
    "swapping",
    "swapped",
    "prewarming",
    "ready",
    "swapping",
    "swapped",
  ]);

  unsubscribe();
  controller.dispose();
});

test("preserves playbackRate, volume, muted, audio mastering, and zero-black-flash ordering", async () => {
  const timeline: string[] = [];
  const slotA = makeFakeVideo("A", { readyState: 4, paused: false });
  const slotB = makeFakeVideo("B", { readyState: 3, paused: true });

  slotA.playbackRate = 1.5;
  slotA.volume = 0.65;
  slotA.muted = false;

  // Track exact call order to verify standby plays BEFORE active pauses
  const origPlayB = slotB.play.bind(slotB);
  slotB.play = async () => {
    timeline.push("B:play");
    await origPlayB();
  };
  const origPauseA = slotA.pause.bind(slotA);
  slotA.pause = () => {
    timeline.push("A:pause");
    origPauseA();
  };

  const mastering: AudioMasteringSettings = {
    dialogueClarity: true,
    lateNightLimiter: true,
    spatialCrossfeed: false,
  };
  let transferredTo: BingeVideoElement | null = null;
  let transferredSettings: AudioMasteringSettings | undefined;

  const controller = createGaplessBingeController({
    slotA,
    slotB,
    getAudioMasteringSettings: () => mastering,
    onTransferAudioMastering: (ctx) => {
      timeline.push("audio:transfer");
      transferredTo = ctx.nextVideo;
      transferredSettings = ctx.settings;
      return true;
    },
  });

  await controller.prewarm({ episodeKey: "ep2", url: "https://cdn.example.com/ep2.mp4" });
  const result = await controller.swap();

  assert.equal(slotB.playbackRate, 1.5);
  assert.equal(slotB.volume, 0.65);
  assert.equal(slotB.muted, false);
  assert.equal(result.audioMasteringTransferred, true);
  assert.equal(transferredTo, slotB);
  assert.deepEqual(transferredSettings, mastering);
  assert.equal(result.playRejected, false);

  // Zero-black-flash invariant: audio transfer -> standby play -> active pause
  assert.deepEqual(timeline, ["audio:transfer", "B:play", "A:pause"]);

  controller.dispose();
});

test("preserves Fullscreen (container & video-level) and Picture-in-Picture with graceful degradation", async () => {
  const prevDocument = (globalThis as any).document;

  try {
    // 1. Container fullscreen: preserved with zero API calls
    const container = { id: "player-container" } as unknown as Element;
    const slotA = makeFakeVideo("A", { readyState: 4, paused: false });
    const slotB = makeFakeVideo("B", { readyState: 3, paused: true });

    (globalThis as any).document = {
      fullscreenElement: container,
      pictureInPictureElement: slotA,
    };

    const controller = createGaplessBingeController({ slotA, slotB, container });
    await controller.prewarm({ episodeKey: "ep2", url: "https://cdn.example.com/ep2.mp4" });
    const res1 = await controller.swap();

    assert.equal(res1.preserved.wasFullscreen, true);
    assert.equal(res1.preserved.wasContainerFullscreen, true);
    assert.equal(res1.fullscreenPreserved, true);
    assert.equal(res1.preserved.wasPictureInPicture, true);
    assert.equal(res1.pipPreserved, true);
    assert.ok(slotB._ops.includes("B:requestPiP"));
    assert.equal(slotB._ops.includes("B:requestFullscreen"), false);

    // 2. Direct video fullscreen + PiP rejection -> swap still succeeds gracefully
    const slotC = makeFakeVideo("C", { readyState: 4, paused: false });
    const slotD = makeFakeVideo("D", { readyState: 3, paused: true });
    slotD._failPip = true;

    (globalThis as any).document = {
      fullscreenElement: slotC,
      pictureInPictureElement: slotC,
    };

    const controller2 = createGaplessBingeController({ slotA: slotC, slotB: slotD });
    await controller2.prewarm({ episodeKey: "ep3", url: "https://cdn.example.com/ep3.mp4" });
    const res2 = await controller2.swap();

    assert.equal(res2.swapped, true);
    assert.equal(res2.fullscreenPreserved, true);
    assert.ok(slotD._ops.includes("D:requestFullscreen"));
    assert.equal(res2.pipPreserved, false); // gracefully degraded
  } finally {
    if (prevDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = prevDocument;
    }
  }
});

test("error recovery, timeout handling, cancelPrewarm, and reset", async () => {
  const slotA = makeFakeVideo("A", { readyState: 4, paused: false });
  const slotB = makeFakeVideo("B", { readyState: 0, paused: true });

  const controller = createGaplessBingeController({
    slotA,
    slotB,
    prewarmTimeoutMs: 250,
  });

  // 1. Prewarm media error -> state becomes "error"
  const pErr = controller.prewarm({ episodeKey: "ep-err", url: "https://cdn.example.com/bad.mp4" });
  queueMicrotask(() => slotB.emit("error"));
  const okErr = await pErr;
  assert.equal(okErr, false);
  assert.equal(controller.getState(), "error");
  assert.equal(controller.getLastError()?.code, "MEDIA_ERROR");

  // 2. Swap from error state throws cleanly
  await assert.rejects(() => controller.swap(), /Cannot swap from state/);

  // 3. Reset recovers back to idle
  await controller.reset();
  assert.equal(controller.getState(), "idle");
  assert.equal(controller.getLastError(), null);

  // 4. Prewarm timeout -> PREWARM_TIMEOUT error
  const okTimeout = await controller.prewarm({
    episodeKey: "ep-timeout",
    url: "https://cdn.example.com/slow.mp4",
  });
  assert.equal(okTimeout, false);
  assert.equal(controller.getState(), "error");
  assert.equal(controller.getLastError()?.code, "PREWARM_TIMEOUT");

  // 5. Cancel pending prewarm cleanly returns to idle
  await controller.reset();
  const pCancel = controller.prewarm({
    episodeKey: "ep-cancel",
    url: "https://cdn.example.com/cancel.mp4",
  });
  await controller.cancelPrewarm();
  const okCancel = await pCancel;
  assert.equal(okCancel, false);
  assert.equal(controller.getState(), "idle");

  controller.dispose();
});

test("HLS attachSource/detachSource pre-warms non-Safari .m3u8 without MEDIA_ERROR and cleans up outgoing slots across A->B->A swaps", async () => {
  const slotA = makeFakeVideo("A", { readyState: 4, paused: false });
  const slotB = makeFakeVideo("B", { readyState: 0, paused: true });

  // Simulate non-Safari HLS.js instances keyed by <video> element
  const activeHls = new Map<BingeVideoElement, { url: string; destroyed: boolean }>();
  const detachLog: string[] = [];

  const controller = createGaplessBingeController({
    slotA,
    slotB,
    attachSource: async (video, source, signal) => {
      const inst = { url: source.url, destroyed: false };
      activeHls.set(video, inst);
      signal?.addEventListener("abort", () => {
        inst.destroyed = true;
        activeHls.delete(video);
      });
      // Non-Safari HLS.js feeds MSE without setting video.src directly to .m3u8
      queueMicrotask(() => {
        if (signal?.aborted) return;
        (video as FakeVideo).setReadyState(3);
        (video as FakeVideo).emit("canplay");
      });
    },
    detachSource: async (video) => {
      detachLog.push(video === slotA ? "detach:A" : "detach:B");
      const inst = activeHls.get(video);
      if (inst) {
        inst.destroyed = true;
        activeHls.delete(video);
      }
      video.pause();
      video.removeAttribute?.("src");
      video.load();
    },
  });

  // Episode 1 playing on slot A -> pre-warm Episode 2 (.m3u8) on slot B
  const ep2Ready = await controller.prewarm({
    episodeKey: "show1:2:sub",
    url: "https://cdn.example.com/ep2/master.m3u8",
  });
  assert.equal(ep2Ready, true);
  assert.equal(controller.getState(), "ready");
  assert.equal(controller.getLastError(), null);
  assert.equal(activeHls.get(slotB)?.url, "https://cdn.example.com/ep2/master.m3u8");

  // Swap 1 (A -> B): Ep 2 plays on slot B, Ep 1 on slot A is paused & detached (zero double audio)
  const swap1 = await controller.swap();
  assert.equal(swap1.swapped, true);
  assert.equal(swap1.activeSlot, "B");
  assert.equal(slotB.paused, false);
  assert.equal(slotA.paused, true);
  assert.equal(slotB.style?.opacity, "1");
  assert.equal(slotA.style?.opacity, "0");
  assert.equal(activeHls.has(slotB), true);
  assert.deepEqual(detachLog, ["detach:A"]);

  // Episode 2 playing on slot B -> pre-warm Episode 3 (.m3u8) on slot A (now standby)
  const ep3Ready = await controller.prewarm({
    episodeKey: "show1:3:sub",
    url: "https://cdn.example.com/ep3/master.m3u8",
  });
  assert.equal(ep3Ready, true);
  assert.equal(activeHls.get(slotA)?.url, "https://cdn.example.com/ep3/master.m3u8");

  // Swap 2 (B -> A): Ep 3 plays on slot A, Ep 2 HLS instance on slot B is destroyed & detached
  const ep2Hls = activeHls.get(slotB);
  const swap2 = await controller.swap();
  assert.equal(swap2.swapped, true);
  assert.equal(swap2.previousSlot, "B");
  assert.equal(swap2.activeSlot, "A");
  assert.equal(slotA.paused, false);
  assert.equal(slotB.paused, true);
  assert.equal(ep2Hls?.destroyed, true);
  assert.equal(activeHls.has(slotB), false);
  assert.equal(activeHls.get(slotA)?.url, "https://cdn.example.com/ep3/master.m3u8");
  assert.deepEqual(detachLog, ["detach:A", "detach:B"]);

  controller.dispose();
});

test("dispose() pauses and detaches standby video while keeping active slot visible (finale safety)", async () => {
  const slotA = makeFakeVideo("A", { readyState: 4, paused: false });
  const slotB = makeFakeVideo("B", { readyState: 3, paused: true });
  let detachedStandby: BingeVideoElement | null = null;

  const controller = createGaplessBingeController({
    slotA,
    slotB,
    detachSource: (video) => {
      detachedStandby = video;
      video.pause();
      video.removeAttribute?.("src");
    },
  });

  await controller.prewarm({
    episodeKey: "show1:12:sub",
    url: "https://cdn.example.com/finale.mp4",
  });
  const swap = await controller.swap();
  assert.equal(swap.activeSlot, "B");
  assert.equal(slotB.paused, false);
  assert.equal(slotB.style?.opacity, "1");
  assert.equal(slotA.style?.opacity, "0");

  // Simulate manual prewarm on standby slot A, then dispose
  slotA._paused = false;
  controller.dispose();

  // Active slot B stays visible at full opacity while standby slot A is paused & detached
  assert.equal(detachedStandby, slotA);
  assert.equal(slotA.paused, true);
  assert.equal(slotB.style?.opacity, "1");
  assert.equal(slotB.style?.zIndex, "2");
  assert.equal(slotA.style?.opacity, "0");
  assert.equal(slotA.style?.zIndex, "1");
});

test("resolveGaplessNextEpisodeSpec enforces episodeKey binding and autoNext/skipFiller guardrails", () => {
  // Exact match succeeds
  assert.deepEqual(
    resolveGaplessNextEpisodeSpec({
      catalogId: "anime-42",
      nextEp: 2,
      lang: "sub",
      autoNext: true,
      skipFiller: false,
      prefetched: { episodeKey: "anime-42:2:sub", url: "https://cdn.example.com/ep2.m3u8" },
    }),
    { episodeKey: "anime-42:2:sub", url: "https://cdn.example.com/ep2.m3u8" }
  );

  // Stale prefetch from Episode 2 must NEVER match Episode 3 after advancing
  assert.equal(
    resolveGaplessNextEpisodeSpec({
      catalogId: "anime-42",
      nextEp: 3,
      lang: "sub",
      autoNext: true,
      skipFiller: false,
      prefetched: { episodeKey: "anime-42:2:sub", url: "https://cdn.example.com/ep2.m3u8" },
    }),
    null
  );

  // Stale prefetch from sub must NEVER match dub after language switch
  assert.equal(
    resolveGaplessNextEpisodeSpec({
      catalogId: "anime-42",
      nextEp: 2,
      lang: "dub",
      autoNext: true,
      skipFiller: false,
      prefetched: { episodeKey: "anime-42:2:sub", url: "https://cdn.example.com/ep2-sub.m3u8" },
    }),
    null
  );

  // Stale prefetch from another show must NEVER match after catalogId switch
  assert.equal(
    resolveGaplessNextEpisodeSpec({
      catalogId: "anime-99",
      nextEp: 2,
      lang: "sub",
      autoNext: true,
      skipFiller: false,
      prefetched: { episodeKey: "anime-42:2:sub", url: "https://cdn.example.com/ep2.m3u8" },
    }),
    null
  );

  // Finale (nextEp === null) returns null
  assert.equal(
    resolveGaplessNextEpisodeSpec({
      catalogId: "anime-42",
      nextEp: null,
      lang: "sub",
      autoNext: true,
      skipFiller: false,
      prefetched: { episodeKey: "anime-42:12:sub", url: "https://cdn.example.com/ep12.m3u8" },
    }),
    null
  );

  // Disabled autoNext blocks gapless swap
  assert.equal(
    resolveGaplessNextEpisodeSpec({
      catalogId: "anime-42",
      nextEp: 2,
      lang: "sub",
      autoNext: false,
      skipFiller: false,
      prefetched: { episodeKey: "anime-42:2:sub", url: "https://cdn.example.com/ep2.m3u8" },
    }),
    null
  );

  // Active canon filler-skip routing blocks direct gapless swap
  assert.equal(
    resolveGaplessNextEpisodeSpec({
      catalogId: "anime-42",
      nextEp: 2,
      lang: "sub",
      autoNext: true,
      skipFiller: true,
      prefetched: { episodeKey: "anime-42:2:sub", url: "https://cdn.example.com/ep2.m3u8" },
    }),
    null
  );
});

