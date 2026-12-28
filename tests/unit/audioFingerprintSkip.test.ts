import test from "node:test";
import assert from "node:assert/strict";
import {
  computeBandEnergies,
  computeFingerprintSimilarity,
  computeRadix2Magnitudes,
  computeRmsEnergy,
  computeSpectralFlux,
  computeSpectralHash,
  createAudioFingerprintCollector,
  deserializeFingerprint,
  detectOpEdHeuristic,
  detectOpEdWindows,
  detectSilenceBoundaries,
  extractFingerprintFromPcm,
  FINGERPRINT_NUM_BANDS,
  hammingDistance32,
  matchCrossEpisodeWindow,
  SeriesFingerprintStore,
  serializeFingerprint,
  sliceFingerprint,
  toSkipMarkers,
  type AudioFingerprint,
  type StorageLike,
} from "../../src/lib/audioFingerprintSkip";

/**
 * Synthesizes a mono PCM signal for an anime episode where:
 *  - Dialogue sections have low/moderate intermittent energy
 *  - Musical theme sections (OP/ED) have distinct multi-harmonic chord patterns
 *    with higher sustained energy, bracketed by brief silence dips.
 */
function synthesizeEpisodePcm(options: {
  durationSec: number;
  sampleRate: number;
  opStartSec: number;
  opDurationSec: number;
  edStartSec: number;
  edDurationSec: number;
  seedOffset?: number;
}): Float32Array {
  const { durationSec, sampleRate, opStartSec, opDurationSec, edStartSec, edDurationSec } = options;
  const totalSamples = Math.floor(durationSec * sampleRate);
  const pcm = new Float32Array(totalSamples);
  const seedOffset = options.seedOffset ?? 0;

  const opEnd = opStartSec + opDurationSec;
  const edEnd = edStartSec + edDurationSec;

  // Deterministic musical chord progressions for OP and ED
  const opChords = [
    [220, 440, 659.25, 1318.5],
    [246.94, 493.88, 739.99, 1479.98],
    [261.63, 523.25, 783.99, 1567.98],
    [196.0, 392.0, 587.33, 1174.66],
    [293.66, 587.33, 880.0, 1760.0],
    [329.63, 659.25, 987.77, 1975.53],
  ];
  const edChords = [
    [174.61, 349.23, 523.25, 1046.5],
    [164.81, 329.63, 493.88, 987.77],
    [146.83, 293.66, 440.0, 880.0],
    [130.81, 261.63, 392.0, 783.99],
  ];

  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;

    // 1s silence dips right before/after OP and ED
    const nearOpBoundary =
      (t >= opStartSec - 1.0 && t < opStartSec) || (t >= opEnd && t < opEnd + 1.0);
    const nearEdBoundary =
      (t >= edStartSec - 1.0 && t < edStartSec) || (t >= edEnd && t < edEnd + 1.0);
    if (nearOpBoundary || nearEdBoundary) {
      pcm[i] = 0;
      continue;
    }

    // OP musical region
    if (t >= opStartSec && t < opEnd) {
      const localT = t - opStartSec;
      const chordIdx = Math.floor(localT / 3) % opChords.length;
      const chord = opChords[chordIdx];
      let sample = 0;
      for (let c = 0; c < chord.length; c += 1) {
        sample += Math.sin(2 * Math.PI * chord[c] * localT) * (0.22 / (c + 1));
      }
      // Add rhythmic pulse
      const beat = 0.75 + 0.25 * Math.sin(2 * Math.PI * 2.1 * localT);
      pcm[i] = sample * beat * 1.4;
      continue;
    }

    // ED musical region
    if (t >= edStartSec && t < edEnd) {
      const localT = t - edStartSec;
      const chordIdx = Math.floor(localT / 4) % edChords.length;
      const chord = edChords[chordIdx];
      let sample = 0;
      for (let c = 0; c < chord.length; c += 1) {
        sample += Math.sin(2 * Math.PI * chord[c] * localT) * (0.2 / (c + 1));
      }
      pcm[i] = sample * 1.3;
      continue;
    }

    // Dialogue region: intermittent lower-energy speech-like modulation
    const syllableGate = Math.sin(2 * Math.PI * 0.45 * (t + seedOffset)) > -0.1 ? 1 : 0.15;
    const freq = 180 + 90 * Math.sin(2 * Math.PI * 0.3 * (t + seedOffset));
    pcm[i] = Math.sin(2 * Math.PI * freq * t) * 0.08 * syllableGate;
  }

  return pcm;
}

function makeFakeStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

test("TypedArray DSP primitives: RMS, FFT magnitudes, 8-band energies, flux, and 32-bit hash", () => {
  const sampleRate = 8000;
  const n = 512;
  const sine440 = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    sine440[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }

  const rms = computeRmsEnergy(sine440);
  assert.ok(rms > 0.68 && rms < 0.73, `expected ~0.707 RMS, got ${rms}`);

  const mags = computeRadix2Magnitudes(sine440, n);
  assert.equal(mags.length, n / 2);

  // Peak bin should be near 440 / (8000 / 512) = 28.16
  let peakBin = 0;
  for (let i = 1; i < mags.length; i += 1) {
    if (mags[i] > mags[peakBin]) peakBin = i;
  }
  assert.ok(Math.abs(peakBin - 28) <= 1, `expected peak near bin 28, got ${peakBin}`);

  const bands1 = computeBandEnergies(mags, sampleRate, FINGERPRINT_NUM_BANDS);
  assert.equal(bands1.length, FINGERPRINT_NUM_BANDS);

  const bands2 = new Float32Array(bands1);
  bands2[0] += 0.25;
  const flux = computeSpectralFlux(bands2, bands1);
  assert.ok(flux > 0);

  const h1 = computeSpectralHash(bands1, null);
  const h2 = computeSpectralHash(bands1, null);
  assert.equal(h1, h2);
  assert.equal(hammingDistance32(h1, h2), 0);
  assert.equal(hammingDistance32(0xffffffff, 0x00000000), 32);
  assert.equal(hammingDistance32(0b10101, 0b10011), 2);
});

test("heuristic detector locates ~90s OP and ED windows on a single simulcast episode", () => {
  // Compact 8-minute (480s) synthetic episode at 4000 Hz for fast deterministic testing
  const sampleRate = 4000;
  const pcm = synthesizeEpisodePcm({
    durationSec: 480,
    sampleRate,
    opStartSec: 45,
    opDurationSec: 90,
    edStartSec: 360,
    edDurationSec: 90,
  });

  const fp = extractFingerprintFromPcm(pcm, sampleRate, {
    frameRateHz: 2,
    fftSize: 256,
  });

  const boundaries = detectSilenceBoundaries(fp);
  assert.ok(boundaries.length >= 4);

  const detected = detectOpEdHeuristic(fp, {
    sceneCutsSec: [45, 135, 360, 450],
  });

  const op = detected.find((w) => w.type === "op");
  const ed = detected.find((w) => w.type === "ed");

  assert.ok(op, "expected OP window to be detected");
  assert.ok(ed, "expected ED window to be detected");
  assert.ok(Math.abs(op.start - 45) <= 3, `OP start ${op.start} expected near 45s`);
  assert.ok(Math.abs(op.end - 135) <= 3, `OP end ${op.end} expected near 135s`);
  assert.ok(Math.abs(ed.start - 360) <= 3, `ED start ${ed.start} expected near 360s`);
  assert.ok(Math.abs(ed.end - 450) <= 3, `ED end ${ed.end} expected near 450s`);
  assert.equal(op.method, "heuristic");

  const markers = toSkipMarkers(detected);
  assert.equal(markers.length, 2);
  assert.equal(markers[0].label, "Opening");
  assert.equal(markers[1].label, "Ending");
});

test("cross-episode fingerprint matching locates recurring OP/ED even at shifted timestamps", () => {
  const sampleRate = 4000;

  // Episode 1: OP at 30..120s, ED at 350..440s
  const ep1Pcm = synthesizeEpisodePcm({
    durationSec: 480,
    sampleRate,
    opStartSec: 30,
    opDurationSec: 90,
    edStartSec: 350,
    edDurationSec: 90,
    seedOffset: 1,
  });
  const ep1Fp = extractFingerprintFromPcm(ep1Pcm, sampleRate, {
    frameRateHz: 2,
    fftSize: 256,
  });

  // Extract reference OP & ED clips from Episode 1
  const refOp = sliceFingerprint(ep1Fp, 30, 120);
  const refEd = sliceFingerprint(ep1Fp, 350, 440);

  // Episode 2: longer cold open -> OP shifted to 85..175s, ED shifted to 370..460s
  const ep2Pcm = synthesizeEpisodePcm({
    durationSec: 480,
    sampleRate,
    opStartSec: 85,
    opDurationSec: 90,
    edStartSec: 370,
    edDurationSec: 90,
    seedOffset: 17,
  });
  const ep2Fp = extractFingerprintFromPcm(ep2Pcm, sampleRate, {
    frameRateHz: 2,
    fftSize: 256,
  });

  const matchedOp = matchCrossEpisodeWindow(ep2Fp, refOp, { type: "op" });
  const matchedEd = matchCrossEpisodeWindow(ep2Fp, refEd, { type: "ed" });

  assert.ok(matchedOp, "expected cross-episode OP match");
  assert.ok(matchedEd, "expected cross-episode ED match");
  assert.equal(matchedOp.method, "cross-episode");
  assert.ok(matchedOp.confidence >= 0.85, `expected high OP confidence, got ${matchedOp.confidence}`);
  assert.ok(Math.abs(matchedOp.start - 85) <= 2, `matched OP start ${matchedOp.start} near 85s`);
  assert.ok(Math.abs(matchedOp.end - 175) <= 2, `matched OP end ${matchedOp.end} near 175s`);
  assert.ok(Math.abs(matchedEd.start - 370) <= 2, `matched ED start ${matchedEd.start} near 370s`);

  // Verify combined detectOpEdWindows uses cross-episode matches when references exist
  const combined = detectOpEdWindows(ep2Fp, { op: refOp, ed: refEd });
  assert.equal(combined.length, 2);
  assert.equal(combined[0].method, "cross-episode");
  assert.equal(combined[1].method, "cross-episode");

  // Verify silent fingerprints do NOT produce false positive similarity
  const silentFp: AudioFingerprint = {
    frameRateHz: 2,
    durationSec: 90,
    energies: new Float32Array(180),
    flux: new Float32Array(180),
    hashes: new Uint32Array(180),
  };
  assert.equal(computeFingerprintSimilarity(silentFp, 0, silentFp, 0, 180), 0);
});

test("fingerprint serialization roundtrip and bounded LRU SeriesFingerprintStore", () => {
  const fp: AudioFingerprint = {
    frameRateHz: 2,
    durationSec: 4,
    energies: new Float32Array([0.1, 0.5, 0.8, 0.2]),
    flux: new Float32Array([0.0, 0.3, 0.4, 0.1]),
    hashes: new Uint32Array([0x12345678, 0xabcdef01, 0x00ff00ff, 0xdeadbeef]),
  };

  const serialized = serializeFingerprint(fp);
  const restored = deserializeFingerprint(serialized);
  assert.ok(restored);
  assert.equal(restored.frameRateHz, 2);
  assert.equal(restored.durationSec, 4);
  assert.deepEqual(Array.from(restored.hashes), Array.from(fp.hashes));
  for (let i = 0; i < fp.energies.length; i += 1) {
    assert.ok(Math.abs(restored.energies[i] - fp.energies[i]) < 0.01);
  }

  // Store bounded to maxSeries = 2
  const storage = makeFakeStorage();
  const store = new SeriesFingerprintStore({ maxSeries: 2, storage });
  store.saveReference("series-1", "op", fp);
  store.saveReference("series-2", "op", fp);
  store.saveReference("series-3", "ed", fp); // evicts series-1

  assert.equal(store.size, 2);
  assert.equal(store.getReferences("series-1").op, null);
  assert.ok(store.getReferences("series-2").op);
  assert.ok(store.getReferences("series-3").ed);

  // Rehydrate from storage
  const reloaded = new SeriesFingerprintStore({ maxSeries: 2, storage });
  assert.equal(reloaded.size, 2);
  assert.ok(reloaded.getReferences("series-3").ed);
});

test("live Web Audio collector guards missing AudioContext and detects CORS-tainted zero frames", () => {
  // 1. Missing AudioContext (Chrome 64 / headless Node without window) -> graceful no-op
  const unsupported = createAudioFingerprintCollector();
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.start(), false);
  assert.equal(unsupported.sampleOnce(), false);
  assert.deepEqual(unsupported.detect(), []);
  unsupported.dispose();

  // 2. Active mocked AudioContext + AnalyserNode sampling
  let zeroOutput = false;
  const fakeAnalyser: any = {
    fftSize: 256,
    frequencyBinCount: 128,
    smoothingTimeConstant: 0.25,
    getByteFrequencyData(arr: Uint8Array) {
      arr.fill(zeroOutput ? 0 : 140);
    },
    getFloatTimeDomainData(arr: Float32Array) {
      arr.fill(zeroOutput ? 0 : 0.35);
    },
    disconnect() {},
  };
  const fakeSource: any = {
    connect() {},
    disconnect() {},
  };
  const fakeCtx: any = {
    sampleRate: 44100,
    destination: {},
    createAnalyser: () => fakeAnalyser,
    createMediaElementSource: () => fakeSource,
  };
  const fakeVideo = {
    paused: false,
    muted: false,
    currentTime: 10,
    duration: 1440,
  };

  const collector = createAudioFingerprintCollector({
    audioContext: fakeCtx,
    video: fakeVideo,
    frameRateHz: 2,
    fftSize: 256,
  });

  assert.equal(collector.supported, true);
  assert.equal(collector.corsTainted, false);
  assert.equal(collector.sampleOnce(), true);
  assert.equal(collector.sampleOnce(), true);
  assert.equal(collector.frameCount, 2);
  assert.ok(collector.getFingerprint().energies[0] > 0.3);

  // Simulate CORS-tainted silent output (12+ consecutive zero frames while unmuted & playing)
  zeroOutput = true;
  for (let i = 0; i < 15; i += 1) {
    collector.sampleOnce();
  }
  assert.equal(collector.corsTainted, true);
  assert.equal(collector.start(), false);
  assert.deepEqual(collector.detect(), []);

  collector.dispose();
});
