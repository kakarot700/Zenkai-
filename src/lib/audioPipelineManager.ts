// ─────────────────────────────────────────────────────────────
//  Singleton AudioPipelineManager
//
//  Owns the single shared `AudioContext` and `MediaElementAudioSourceNode`
//  per `<video>` element (preventing `HTMLMediaElement already connected`
//  errors and fixing the critical bug where closing a private AudioContext
//  in audioFingerprintSkip.ts permanently muted `<video>`).
//
//  Signal chain:
//    source ─┬─> boostGain (upstream!) -> stableCompressor -> [masteringChain]
//            │      -> truePeakLimiter (2x oversampled -1.0 dBTP) -> destination
//            └─> [passive consumer tap(s): e.g. audioFingerprintSkip AnalyserNode]
// ─────────────────────────────────────────────────────────────

import { getAudioContextConstructor } from "./browserCompat.js";
import type { AudioMasteringChain, AudioMasteringSettings } from "./audioMastering.js";

/** -1.0 dBTP linear ceiling: 10^(-1/20) ≈ 0.89125 */
export const TRUE_PEAK_CEILING_LINEAR = 0.8912509381337456;

/**
 * Generates a smooth soft-clip / brickwall transfer curve capped strictly at
 * `-1.0 dBTP` (`0.89125`), intended for a `2x`-oversampled `WaveShaperNode`.
 */
export function buildTruePeakLimiterCurve(
  ceiling = TRUE_PEAK_CEILING_LINEAR,
  samples = 512
): Float32Array {
  const n = Math.max(32, Math.floor(samples));
  const curve = new Float32Array(n);
  const safeCeiling = Math.max(0.1, Math.min(1, ceiling));
  // Soft knee starts at 80% of ceiling and asymptotically approaches safeCeiling
  const knee = safeCeiling * 0.8;
  const headroom = safeCeiling - knee;
  for (let i = 0; i < n; i += 1) {
    const x = (i * 2) / (n - 1) - 1;
    const ax = Math.abs(x);
    if (ax <= knee) {
      curve[i] = x;
    } else {
      const excess = (ax - knee) / headroom;
      const shaped = knee + headroom * Math.tanh(excess);
      curve[i] = Math.sign(x) * Math.min(safeCeiling, shaped);
    }
  }
  return curve;
}

export interface ManagedAudioGraph {
  readonly ctx: AudioContext;
  readonly source: MediaElementAudioSourceNode;
  readonly boostGain: GainNode;
  readonly stableCompressor: DynamicsCompressorNode;
  readonly truePeakLimiter: WaveShaperNode | null;
  readonly outputNode: AudioNode;
  masteringChain: AudioMasteringChain | null;
  readonly consumers: Map<string, AudioNode>;
}

function safeDisconnect(node: AudioNode | null | undefined, target?: AudioNode): void {
  if (!node) return;
  try {
    if (target) {
      node.disconnect(target);
    } else {
      node.disconnect();
    }
  } catch {
    /* ignore disconnect errors */
  }
}

export class AudioPipelineManager {
  private readonly graphs = new WeakMap<HTMLMediaElement, ManagedAudioGraph>();

  /**
   * Acquire or reuse the singleton audio pipeline for a `<video>` element.
   * Never calls `createMediaElementSource` twice on the same element.
   */
  acquire(video: HTMLMediaElement): ManagedAudioGraph | null {
    const existing = this.graphs.get(video);
    if (existing) {
      if (existing.ctx.state === "suspended") {
        void Promise.resolve(existing.ctx.resume()).catch(() => undefined);
      }
      return existing;
    }

    const AudioCtx = getAudioContextConstructor();
    if (!AudioCtx) return null;

    let ctx: AudioContext | null = null;
    let source: MediaElementAudioSourceNode | null = null;
    let boostGain: GainNode | null = null;
    let stableCompressor: DynamicsCompressorNode | null = null;
    let truePeakLimiter: WaveShaperNode | null = null;

    try {
      ctx = new AudioCtx();
      source = ctx.createMediaElementSource(video);

      // Volume boost is placed UPSTREAM of the compressor and 2x-oversampled -1.0 dBTP limiter
      boostGain = ctx.createGain();
      boostGain.gain.value = 1;

      stableCompressor = ctx.createDynamicsCompressor();
      stableCompressor.threshold.value = 0;
      stableCompressor.knee.value = 0;
      stableCompressor.ratio.value = 1;
      stableCompressor.attack.value = 0.005;
      stableCompressor.release.value = 0.25;

      if (typeof ctx.createWaveShaper === "function") {
        truePeakLimiter = ctx.createWaveShaper();
        truePeakLimiter.curve = buildTruePeakLimiterCurve() as Float32Array<ArrayBuffer>;
        truePeakLimiter.oversample = "2x";
      }

      source.connect(boostGain);
      boostGain.connect(stableCompressor);

      const outputNode: AudioNode = truePeakLimiter ?? stableCompressor;
      if (truePeakLimiter) {
        stableCompressor.connect(truePeakLimiter);
      }
      if (ctx.destination) {
        outputNode.connect(ctx.destination);
      }

      const graph: ManagedAudioGraph = {
        ctx,
        source,
        boostGain,
        stableCompressor,
        truePeakLimiter,
        outputNode,
        masteringChain: null,
        consumers: new Map<string, AudioNode>(),
      };

      this.graphs.set(video, graph);
      if (ctx.state === "suspended") {
        void Promise.resolve(ctx.resume()).catch(() => undefined);
      }
      return graph;
    } catch {
      safeDisconnect(source);
      safeDisconnect(boostGain);
      safeDisconnect(stableCompressor);
      safeDisconnect(truePeakLimiter);
      if (ctx && typeof ctx.close === "function") {
        try {
          void Promise.resolve(ctx.close()).catch(() => undefined);
        } catch {
          /* ignore */
        }
      }
      return null;
    }
  }

  /** Retrieve an already-initialized graph without creating one. */
  get(video: HTMLMediaElement): ManagedAudioGraph | null {
    return this.graphs.get(video) ?? null;
  }

  /** Set volume boost (1.0 / 1.5 / 2.0) upstream of the -1.0 dBTP brickwall limiter. */
  setVolumeBoost(video: HTMLMediaElement, boost: number): boolean {
    const graph = this.acquire(video);
    if (!graph) return false;
    const safeBoost = Number.isFinite(boost) ? Math.max(0, Math.min(3, boost)) : 1;
    graph.boostGain.gain.value = safeBoost;
    return true;
  }

  /** Toggle Stable Volume dynamic compression. */
  setStableVolume(video: HTMLMediaElement, enabled: boolean): boolean {
    const graph = this.acquire(video);
    if (!graph) return false;
    graph.stableCompressor.threshold.value = enabled ? -24 : 0;
    graph.stableCompressor.knee.value = enabled ? 28 : 0;
    graph.stableCompressor.ratio.value = enabled ? 8 : 1;
    return true;
  }

  /**
   * Insert or update the optional mastering DSP chain between `stableCompressor`
   * and `truePeakLimiter` (so boost stays upstream of both mastering & -1.0 dBTP limiter).
   */
  attachMasteringChain(
    video: HTMLMediaElement,
    createChain: (ctx: AudioContext, settings: AudioMasteringSettings) => AudioMasteringChain | null,
    settings: AudioMasteringSettings
  ): boolean {
    const graph = this.acquire(video);
    if (!graph) return false;
    if (graph.masteringChain) {
      graph.masteringChain.apply(settings);
      return true;
    }
    const chain = createChain(graph.ctx, settings);
    if (!chain) return false;

    const downstream: AudioNode | null = graph.truePeakLimiter ?? graph.ctx.destination ?? null;
    safeDisconnect(graph.stableCompressor, downstream ?? undefined);
    graph.stableCompressor.connect(chain.input);
    if (downstream) {
      chain.output.connect(downstream);
    }
    graph.masteringChain = chain;
    return true;
  }

  /**
   * Detach and dispose the mastering DSP chain, cleanly reconnecting
   * `stableCompressor` back to `truePeakLimiter` / `ctx.destination`.
   */
  detachMasteringChain(video: HTMLMediaElement): void {
    const graph = this.graphs.get(video);
    if (!graph || !graph.masteringChain) return;
    const chain = graph.masteringChain;
    graph.masteringChain = null;
    const downstream: AudioNode | null = graph.truePeakLimiter ?? graph.ctx.destination ?? null;
    safeDisconnect(graph.stableCompressor, chain.input);
    safeDisconnect(chain.output, downstream ?? undefined);
    try {
      chain.dispose();
    } catch {
      /* ignore */
    }
    if (downstream) {
      try {
        graph.stableCompressor.connect(downstream);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Attach a passive consumer tap (e.g. `audioFingerprintSkip` AnalyserNode)
   * directly to the shared `MediaElementAudioSourceNode`.
   */
  attachTap(video: HTMLMediaElement, consumerId: string, tapNode: AudioNode): ManagedAudioGraph | null {
    const graph = this.acquire(video);
    if (!graph) return null;
    const prev = graph.consumers.get(consumerId);
    if (prev && prev !== tapNode) {
      safeDisconnect(graph.source, prev);
      safeDisconnect(prev);
    }
    try {
      graph.source.connect(tapNode);
      graph.consumers.set(consumerId, tapNode);
    } catch {
      return null;
    }
    return graph;
  }

  /**
   * Detach a passive consumer tap WITHOUT closing the shared AudioContext or
   * interrupting the main `<video>` audio path to `ctx.destination`.
   */
  detachTap(video: HTMLMediaElement, consumerId: string): void {
    const graph = this.graphs.get(video);
    if (!graph) return;
    const tap = graph.consumers.get(consumerId);
    if (!tap) return;
    graph.consumers.delete(consumerId);
    safeDisconnect(graph.source, tap);
    safeDisconnect(tap);
  }

  /**
   * Suspend (never close) the shared context while the `<video>` element stays mounted.
   * Closing a context bound to a live HTMLMediaElement permanently mutes that element.
   */
  suspend(video: HTMLMediaElement): void {
    const graph = this.graphs.get(video);
    if (!graph) return;
    if (graph.ctx.state === "running" && typeof graph.ctx.suspend === "function") {
      void Promise.resolve(graph.ctx.suspend()).catch(() => undefined);
    }
  }

  /**
   * Full teardown ONLY when the bound `<video>` element itself is unmounting from the DOM.
   * Disconnects Web Audio nodes in deterministic order before closing `AudioContext` so
   * SPA navigation never leaks active AudioContexts.
   */
  dispose(video: HTMLMediaElement): void {
    const graph = this.graphs.get(video);
    if (!graph) return;
    this.graphs.delete(video);

    for (const tap of graph.consumers.values()) {
      safeDisconnect(graph.source, tap);
      safeDisconnect(tap);
    }
    graph.consumers.clear();

    if (graph.masteringChain) {
      const chain = graph.masteringChain;
      graph.masteringChain = null;
      safeDisconnect(graph.stableCompressor, chain.input);
      try {
        chain.dispose();
      } catch {
        /* ignore */
      }
    }

    safeDisconnect(graph.source);
    safeDisconnect(graph.stableCompressor);
    safeDisconnect(graph.boostGain);
    safeDisconnect(graph.truePeakLimiter);

    if (typeof graph.ctx.close === "function") {
      try {
        void Promise.resolve(graph.ctx.close()).catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
  }
}

export const audioPipelineManager = new AudioPipelineManager();
