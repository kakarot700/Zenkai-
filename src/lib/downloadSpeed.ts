// ─────────────────────────────────────────────────────────────
//  Device-Aware & Network-Aware Download Speed Engine
//
//  Optimizes HLS segment concurrency, straggler hedging, and adaptive
//  throughput scaling across every device (desktop fiber, 5G mobile,
//  low-RAM Android, 3G/data-saver) and every edge host (Cloudflare HTTP/3,
//  Vercel HTTP/2, direct CORS CDNs).
// ─────────────────────────────────────────────────────────────

import type { NetworkHint } from "./network.js";
import { isCapacitorAndroid, type RuntimeWindowLike } from "./pwa.js";

export type DownloadSpeedMode = "turbo" | "balanced" | "saver";

export interface DeviceProfile {
  /** Logical CPU cores (navigator.hardwareConcurrency) */
  cores: number;
  /** Approximate device RAM in GB (navigator.deviceMemory) */
  memoryGb: number;
  /** Touch/mobile viewport heuristic */
  isMobile: boolean;
  /** Running inside the native Capacitor Android APK */
  isNativeAndroid?: boolean;
}

export interface ConcurrencyPlan {
  /** Initial parallel segment requests */
  start: number;
  /** Floor so momentary CDN jitter never crushes speed down to 2 threads */
  min: number;
  /** Ceiling for fast HTTP/2 & HTTP/3 pipes */
  max: number;
  /** How many workers to add per positive throughput window */
  step: number;
  /** Whether to fire hedged backup requests for slow tail segments */
  hedge: boolean;
}

/** Read hardware & viewport hints safely on web, Android WebView, and Node. */
export function readDeviceProfile(): DeviceProfile {
  if (typeof navigator === "undefined") {
    return { cores: 4, memoryGb: 4, isMobile: false };
  }
  const nav = navigator as Navigator & { deviceMemory?: number; maxTouchPoints?: number };
  const cores =
    typeof nav.hardwareConcurrency === "number" && nav.hardwareConcurrency > 0
      ? Math.min(32, Math.round(nav.hardwareConcurrency))
      : 4;
  const memoryGb =
    typeof nav.deviceMemory === "number" && nav.deviceMemory > 0 ? nav.deviceMemory : 4;
  const ua = typeof nav.userAgent === "string" ? nav.userAgent : "";
  const isMobile =
    /Android|iPhone|iPad|iPod|Mobile/i.test(ua) ||
    (typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth < 768);
  const isNativeAndroid =
    typeof window !== "undefined" &&
    isCapacitorAndroid(window as unknown as RuntimeWindowLike);
  return { cores, memoryGb, isMobile, isNativeAndroid };
}

/**
 * Compute the fastest safe concurrency plan for this specific device + link.
 *
 * - Desktop on fast Wi-Fi/fiber in Turbo mode pushes 28 -> 48 parallel HTTP/2/3
 *   streams (Cloudflare Pages HTTP/3 & Vercel HTTP/2 multiplex these over a
 *   single connection with near-zero handshake overhead).
 * - Modern mobile on 4G/5G uses 16 -> 28 so the radio stays saturated without
 *   blowing up WebView RAM.
 * - Low-RAM phones (<= 2 GB) or 2G/3G/Data-Saver links stay lean so segments
 *   never queue or trigger mobile OOM kills.
 */
export function computeConcurrencyPlan(
  mode: DownloadSpeedMode,
  hint: NetworkHint,
  device: DeviceProfile
): ConcurrencyPlan {
  // Explicit Save-Data or slow cellular overrides everything to protect the link.
  if (hint.saveData || hint.effectiveType === "slow-2g" || hint.effectiveType === "2g") {
    return { start: 4, min: 3, max: 6, step: 1, hedge: false };
  }
  if (hint.effectiveType === "3g" || (hint.downlinkMbps !== undefined && hint.downlinkMbps < 2)) {
    return { start: 6, min: 4, max: 10, step: 2, hedge: true };
  }

  const lowRam = device.memoryGb <= 2;

  if (mode === "saver") {
    return { start: 6, min: 4, max: 10, step: 2, hedge: false };
  }

  if (mode === "balanced") {
    if (device.isNativeAndroid && !lowRam) {
      return { start: 16, min: 8, max: 26, step: 4, hedge: true };
    }
    if (device.isMobile || lowRam) {
      return { start: 12, min: 6, max: 20, step: 3, hedge: true };
    }
    return { start: 16, min: 8, max: 28, step: 4, hedge: true };
  }

  // Turbo mode — maximum wire speed tailored per device class
  if (lowRam) {
    return { start: 12, min: 6, max: 18, step: 2, hedge: true };
  }
  if (device.isNativeAndroid) {
    return { start: 24, min: 10, max: 40, step: 4, hedge: true };
  }
  if (device.isMobile) {
    return { start: 18, min: 8, max: 30, step: 4, hedge: true };
  }
  // Desktop / tablet with >= 4GB RAM
  const highCore = device.cores >= 6 && device.memoryGb >= 4;
  return {
    start: highCore ? 28 : 22,
    min: 10,
    max: highCore ? 48 : 36,
    step: 4,
    hedge: true,
  };
}

/**
 * Resilient throughput controller for episode downloads.
 *
 * Unlike a permanent-cap halver (where a single brief CDN jitter halfway through
 * an episode permanently collapses 24 workers down to 2 for the remaining 15
 * minutes), this controller uses EWMA smoothing, backs off gently by 25% on
 * genuine congestion, respects `min`, and probes back upward once 2 clean
 * windows recover.
 */
export class AdaptivePoolTuner {
  private readonly min: number;
  private readonly max: number;
  private readonly step: number;
  private readonly windowMs: number;
  private readonly samples: number;
  private current: number;
  private ewmaRate = 0;
  private peakRate = 0;
  private bytes = 0;
  private seen = 0;
  private since: number | null = null;
  private cleanWindowsAfterDrop = 0;
  private softCap: number;

  constructor(options: {
    start: number;
    min?: number;
    max: number;
    step?: number;
    windowMs?: number;
    samples?: number;
  }) {
    this.min = Math.max(1, options.min ?? Math.max(4, Math.floor(options.start / 2)));
    this.max = Math.max(this.min, options.max);
    this.step = Math.max(1, options.step ?? 3);
    this.windowMs = Math.max(250, options.windowMs ?? 1_200);
    this.samples = Math.max(3, options.samples ?? 8);
    this.current = Math.min(this.max, Math.max(this.min, options.start));
    this.softCap = this.max;
  }

  get concurrency(): number {
    return this.current;
  }

  observe(bytes: number, at: number): number {
    if (this.since === null) {
      this.since = at;
      this.bytes = 0;
      return this.current;
    }
    this.bytes += Math.max(0, bytes);
    this.seen += 1;
    const elapsed = at - this.since;
    if (elapsed < this.windowMs && this.seen < this.samples) return this.current;

    const rate = elapsed > 0 ? this.bytes / (elapsed / 1000) : 0;
    this.seen = 0;
    this.bytes = 0;
    this.since = at;
    if (!(rate > 0)) return this.current;

    this.ewmaRate = this.ewmaRate === 0 ? rate : this.ewmaRate * 0.65 + rate * 0.35;

    // Genuine sustained drop (>30% below smoothed peak): trim gently by 25%, never collapse to 2.
    if (this.peakRate > 0 && this.ewmaRate < this.peakRate * 0.7) {
      this.current = Math.max(this.min, Math.round(this.current * 0.75));
      this.softCap = Math.max(this.min + this.step, this.current + this.step);
      this.peakRate = this.ewmaRate;
      this.cleanWindowsAfterDrop = 0;
      return this.current;
    }

    if (this.ewmaRate > this.peakRate) {
      this.peakRate = this.ewmaRate;
    }

    // After 2 healthy windows, lift softCap back toward full ceiling so transient jitter heals.
    this.cleanWindowsAfterDrop += 1;
    if (this.cleanWindowsAfterDrop >= 2 && this.softCap < this.max) {
      this.softCap = Math.min(this.max, this.softCap + this.step);
    }

    if (this.current < this.softCap) {
      this.current = Math.min(this.softCap, this.current + this.step);
    }
    return this.current;
  }
}
