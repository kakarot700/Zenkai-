import test from "node:test";
import assert from "node:assert/strict";
import {
  AUDIO_MASTERING_DEFAULTS,
  buildBypassCurve,
  buildSoftClipCurve,
  createAudioMasteringChain,
  isAnyAudioMasteringActive,
} from "../../src/lib/audioMastering";

function makeFakeParam(initial = 0) {
  const param = {
    value: initial,
    setTargetAtTime(val: number) {
      this.value = val;
    },
  };
  return param;
}

function makeFakeAudioContext(options?: { failCreate?: boolean; omitCrossfeed?: boolean }) {
  const disconnected: unknown[] = [];
  const biquads: Array<{ type: string; frequency: { value: number }; Q: { value: number }; gain: { value: number }; connect: () => void; disconnect: () => void }> = [];
  const compressors: Array<{ threshold: { value: number }; knee: { value: number }; ratio: { value: number }; attack: { value: number }; release: { value: number }; connect: () => void; disconnect: () => void }> = [];
  const gains: Array<{ gain: { value: number }; connect: () => void; disconnect: () => void }> = [];
  const shapers: Array<{ curve: Float32Array | null; oversample: string; connect: () => void; disconnect: () => void }> = [];
  const delays: Array<{ delayTime: { value: number }; connect: () => void; disconnect: () => void }> = [];

  const ctx = {
    currentTime: 1.5,
    createBiquadFilter() {
      if (options?.failCreate) throw new Error("NotSupportedError");
      const node = {
        type: "lowpass",
        frequency: makeFakeParam(350),
        Q: makeFakeParam(1),
        gain: makeFakeParam(0),
        connect: () => {},
        disconnect: () => disconnected.push(node),
      };
      biquads.push(node);
      return node;
    },
    createDynamicsCompressor() {
      const node = {
        threshold: makeFakeParam(0),
        knee: makeFakeParam(0),
        ratio: makeFakeParam(1),
        attack: makeFakeParam(0.003),
        release: makeFakeParam(0.25),
        connect: () => {},
        disconnect: () => disconnected.push(node),
      };
      compressors.push(node);
      return node;
    },
    createGain() {
      const node = {
        gain: makeFakeParam(1),
        connect: () => {},
        disconnect: () => disconnected.push(node),
      };
      gains.push(node);
      return node;
    },
    createWaveShaper() {
      const node = {
        curve: null as Float32Array | null,
        oversample: "none",
        connect: () => {},
        disconnect: () => disconnected.push(node),
      };
      shapers.push(node);
      return node;
    },
    createChannelSplitter: options?.omitCrossfeed
      ? undefined
      : () => {
          const node = { connect: () => {}, disconnect: () => disconnected.push(node) };
          return node;
        },
    createChannelMerger: options?.omitCrossfeed
      ? undefined
      : () => {
          const node = { connect: () => {}, disconnect: () => disconnected.push(node) };
          return node;
        },
    createDelay: options?.omitCrossfeed
      ? undefined
      : () => {
          const node = {
            delayTime: makeFakeParam(0),
            connect: () => {},
            disconnect: () => disconnected.push(node),
          };
          delays.push(node);
          return node;
        },
  };

  return {
    ctx: ctx as unknown as AudioContext,
    biquads,
    compressors,
    gains,
    shapers,
    delays,
    disconnected,
  };
}

test("isAnyAudioMasteringActive reflects active preset flags", () => {
  assert.equal(isAnyAudioMasteringActive(AUDIO_MASTERING_DEFAULTS), false);
  assert.equal(
    isAnyAudioMasteringActive({ ...AUDIO_MASTERING_DEFAULTS, dialogueClarity: true }),
    true
  );
  assert.equal(
    isAnyAudioMasteringActive({ ...AUDIO_MASTERING_DEFAULTS, lateNightLimiter: true }),
    true
  );
  assert.equal(
    isAnyAudioMasteringActive({ ...AUDIO_MASTERING_DEFAULTS, spatialCrossfeed: true }),
    true
  );
});

test("buildSoftClipCurve and buildBypassCurve generate bounded symmetrical transfer curves", () => {
  const soft = buildSoftClipCurve(1.65, 128);
  assert.equal(soft.length, 128);
  assert.ok(Math.abs(soft[0] + 1) < 0.001);
  assert.ok(Math.abs(soft[soft.length - 1] - 1) < 0.001);
  assert.ok(Math.abs(soft[63] + soft[64]) < 0.001);

  const bypass = buildBypassCurve(16);
  assert.equal(bypass.length, 16);
  assert.equal(bypass[0], -1);
  assert.equal(bypass[bypass.length - 1], 1);
});

test("createAudioMasteringChain configures Dialogue Clarity EQ, Late-Night Limiter, and Spatial Crossfeed", () => {
  const fake = makeFakeAudioContext();
  const chain = createAudioMasteringChain(fake.ctx, AUDIO_MASTERING_DEFAULTS);
  assert.ok(chain, "chain should be created");

  // Default bypassed parameters
  assert.equal(fake.biquads[0].type, "highpass");
  assert.equal(fake.biquads[0].frequency.value, 20);
  assert.equal(fake.biquads[1].type, "peaking");
  assert.equal(fake.biquads[1].frequency.value, 2800);
  assert.equal(fake.biquads[1].gain.value, 0);
  assert.equal(fake.compressors[0].ratio.value, 1);
  assert.equal(fake.gains[0].gain.value, 1); // makeupGain
  assert.equal(fake.delays.length, 2);
  assert.equal(fake.delays[0].delayTime.value, 0.0003);

  // Enable all 3 mastering stages
  chain.apply({
    dialogueClarity: true,
    lateNightLimiter: true,
    spatialCrossfeed: true,
  });

  assert.equal(fake.biquads[0].frequency.value, 85);
  assert.equal(fake.biquads[1].gain.value, 3.5);
  assert.equal(fake.compressors[0].threshold.value, -30);
  assert.equal(fake.compressors[0].ratio.value, 12);
  assert.equal(fake.gains[0].gain.value, 1.22);
  assert.equal(fake.shapers[0].curve?.length, 256);
  // Crossfeed dry/wet gains
  assert.equal(fake.gains[1].gain.value, 0.85);
  assert.equal(fake.gains[2].gain.value, 0.85);
  assert.equal(fake.gains[3].gain.value, 0.22);
  assert.equal(fake.gains[4].gain.value, 0.22);

  // Dispose disconnects every created node without throwing
  chain.dispose();
  assert.ok(fake.disconnected.length >= 10);
});

test("createAudioMasteringChain degrades safely when crossfeed nodes are absent or AudioContext throws", () => {
  const partial = makeFakeAudioContext({ omitCrossfeed: true });
  const chain = createAudioMasteringChain(partial.ctx, {
    dialogueClarity: true,
    lateNightLimiter: false,
    spatialCrossfeed: true,
  });
  assert.ok(chain, "chain still works without optional crossfeed nodes");
  chain.dispose();

  const broken = makeFakeAudioContext({ failCreate: true });
  const failed = createAudioMasteringChain(broken.ctx, AUDIO_MASTERING_DEFAULTS);
  assert.equal(failed, null);
});
