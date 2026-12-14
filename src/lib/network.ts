// ─────────────────────────────────────────────────────────────
//  One download, every kind of connection.
//
//  Nobody can be handed more bandwidth than they have. What can be
//  done is spend the bandwidth they *do* have on the smallest file
//  that is still worth watching, and stop wasting it:
//
//  · a 2 Mbps phone cannot win a fight with a 1080p episode — it
//    should be offered the 360p one and told it will take four
//    minutes, not forty;
//  · asking for six segments at once is what fills a fast pipe, and
//    asking for six on a congested one just queues them. The number
//    should follow the measurement instead of a constant;
//  · a single dropped request should not throw away fifteen minutes
//    of an already-downloaded episode.
// ─────────────────────────────────────────────────────────────

/** What the browser is willing to say about the connection. All optional:
    Firefox and Safari expose none of it, so nothing here may be assumed. */
export interface NetworkHint {
  /** "slow-2g" | "2g" | "3g" | "4g", per the Network Information API */
  effectiveType?: string;
  /** estimated downlink, megabits per second */
  downlinkMbps?: number;
  /** estimated round trip, milliseconds */
  rttMs?: number;
  /** the person asked their browser to save data */
  saveData?: boolean;
}

const CONNECTION_KEYS = ["connection", "mozConnection", "webkitConnection"];

/** Reads the hint if the browser has one; never throws, never blocks. */
export function readNetworkHint(): NetworkHint {
  if (typeof navigator === "undefined") return {};
  const source = navigator as unknown as Record<string, unknown>;
  const candidates = CONNECTION_KEYS.map((key) => source[key]).filter(
    (value): value is Record<string, unknown> => Boolean(value) && typeof value === "object"
  );
  const connection = candidates[0];
  const hint: NetworkHint = {};
  if (connection) {
    if (typeof connection.effectiveType === "string") hint.effectiveType = connection.effectiveType;
    if (typeof connection.downlink === "number" && connection.downlink > 0) {
      hint.downlinkMbps = connection.downlink;
    }
    if (typeof connection.rtt === "number" && connection.rtt > 0) hint.rttMs = connection.rtt;
    if (connection.saveData === true) hint.saveData = true;
  }
  return hint;
}

/** A short phrase for the sheet: what the connection looks like, or nothing. */
export function hintLabel(hint: NetworkHint): string | null {
  if (hint.saveData) return "data-saver connection";
  const mbps = hint.downlinkMbps ?? null;
  if (mbps !== null) {
    if (mbps < 1) return "slow connection";
    if (mbps < 3) return "3G-speed connection";
    if (mbps < 10) return "4G-speed connection";
    return "fast connection";
  }
  switch (hint.effectiveType) {
    case "slow-2g":
    case "2g":
      return "slow connection";
    case "3g":
      return "3G-speed connection";
    case "4g":
      return "4G-speed connection";
    default:
      return null;
  }
}

/** Roughly how many megabits per second this connection can take — used only
    to turn a file size into "and it will take this long". */
export function hintMbps(hint: NetworkHint): number | null {
  if (hint.downlinkMbps) return hint.downlinkMbps;
  switch (hint.effectiveType) {
    case "slow-2g":
      return 0.1;
    case "2g":
      return 0.25;
    case "3g":
      return 1.5;
    case "4g":
      return 12;
    default:
      return null;
  }
}

/**
 * The rendition to start on. A slow link gets the smallest file, because a
 * download that finishes in four minutes is faster than one that would have
 * looked better and never finished.
 */
export function suggestHeight(hint: NetworkHint, heights: (number | null)[]): number | null {
  const usable = heights
    .filter((height): height is number => typeof height === "number" && height > 0)
    .sort((a, b) => a - b);
  if (!usable.length) return null;

  const smallest = usable[0];
  // "Save data" is a request, not a measurement: honour it whatever the
  // browser thinks the speed is — and even when it says nothing.
  if (hint.saveData) return smallest;
  const mbps = hintMbps(hint);
  // No hint at all: stay in the middle of what the master offers, so the
  // download is neither the heaviest nor a postage stamp.
  if (mbps === null) return usable[Math.floor((usable.length - 1) / 2)] ?? smallest;

  const ceiling = mbps < 1 ? 360 : mbps < 3 ? 480 : mbps < 10 ? 720 : Number.POSITIVE_INFINITY;

  // The best rendition at or under the ceiling; if the master has nothing
  // that small, the smallest thing it does have.
  let pick = smallest;
  for (const height of usable) if (height <= ceiling) pick = height;
  return pick;
}

/** Seconds a file of `bytes` takes at `bytesPerSecond`, or null if unknown. */
export function etaFor(bytes: number | null, bytesPerSecond: number | null): number | null {
  if (!bytes || !bytesPerSecond || bytesPerSecond <= 0) return null;
  return Math.round(bytes / bytesPerSecond);
}

export interface TunerOptions {
  /** requests to keep in flight before any evidence arrives */
  start?: number;
  min?: number;
  max?: number;
  /** how many to add when more parallelism is still paying off */
  step?: number;
  /** milliseconds of measurement before deciding again */
  windowMs?: number;
  /** …or this many finished requests, whichever comes first */
  samples?: number;
}

/**
 * How many requests this connection actually wants.
 *
 * Bandwidth-bound links do not go faster with more requests, and
 * latency-bound ones only start to once there are several. So: begin at
 * the starting number, then keep adding while each addition measurably
 * improves throughput, and give the addition back when it does not.
 * Pure arithmetic, so the behaviour is testable without a network.
 */
export class SpeedTuner {
  private readonly min: number;
  private readonly max: number;
  private readonly step: number;
  private readonly windowMs: number;
  private readonly samples: number;
  private current: number;
  /** where to stop climbing, lowered when a level is proven not to help */
  private cap: number;
  private best = 0;
  private bytes = 0;
  private seen = 0;
  /** null until the first observation starts the clock */
  private since: number | null = null;

  constructor(options: TunerOptions = {}) {
    this.min = Math.max(1, options.min ?? 2);
    this.max = Math.max(this.min, options.max ?? 6);
    this.step = Math.max(1, options.step ?? 2);
    this.windowMs = Math.max(100, options.windowMs ?? 1500);
    this.samples = Math.max(2, options.samples ?? 6);
    this.current = Math.min(this.max, Math.max(this.min, options.start ?? 3));
    this.cap = this.max;
  }

  /** what the pool should keep in flight right now */
  get concurrency(): number {
    return this.current;
  }

  /**
   * Feed one finished request. Returns the number of requests to keep in
   * flight from now on — the caller grows or shrinks its pool to match.
   *
   * On a latency-bound link more requests only help if they are tried, so
   * an unchanged measurement is a reason to try one more, not a reason to
   * stop. What makes it stop is a level that measurably *loses* throughput:
   * that level becomes the ceiling until something improves by a lot.
   */
  observe(bytes: number, at: number): number {
    if (this.since === null) {
      // The first request only starts the clock: a window measures what
      // arrives *after* it began, not the segment that opened it.
      this.since = at;
      this.bytes = 0;
      return this.current;
    }
    this.bytes += Math.max(0, bytes);
    this.seen += 1;
    const elapsed = at - this.since;
    // A short download would never reach a time window, so a handful of
    // finished requests is enough evidence to decide on as well.
    if (elapsed < this.windowMs && this.seen < this.samples) return this.current;
    this.seen = 0;
    this.since = at;

    const rate = this.bytes / (elapsed / 1000);
    this.bytes = 0;
    if (!(rate > 0)) return this.current;

    if (rate < this.best * 0.85) {
      // The pipe is full or fighting itself. Waiting to hand requests back
      // one at a time costs exactly the seconds the download cannot spare,
      // so halve, and stop climbing past the level that did not pay.
      this.current = Math.max(this.min, Math.floor(this.current / 2));
      this.cap = Math.max(this.min, this.current);
      this.best = rate;
      return this.current;
    }

    if (rate > this.best) this.best = rate;
    if (this.current < this.cap) this.current = Math.min(this.cap, this.current + this.step);
    return this.current;
  }
}

/** Delays for a request that failed — short, then longer, with jitter so a
    hundred segments do not all come back at the same instant. */
export function retryDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(4000, 250 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.75 + random() * 0.5));
}
