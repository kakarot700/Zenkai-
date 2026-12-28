// ─────────────────────────────────────────────────────────────
//  Unified HttpRecoveryFSM + Proactive 80% TTL Signed-URL Refresh
//
//  Consolidates HTTP 401/403/410/429/5xx and network error recovery
//  into a bounded finite-state machine with jittered exponential
//  backoff, relay fallback, and proactive signed-URL refresh at
//  80% of the URL's parseable TTL (JWT exp / query expiry params).
// ─────────────────────────────────────────────────────────────

export type HttpRecoveryState =
  | "idle"
  | "retrying"
  | "refreshing_token"
  | "relay_fallback"
  | "exhausted";

export type HttpRecoveryAction =
  | { type: "retry"; delayMs: number; attempt: number; state: HttpRecoveryState }
  | { type: "refresh-token"; statusCode: number; state: HttpRecoveryState }
  | { type: "switch-relay"; state: HttpRecoveryState }
  | { type: "escalate"; statusCode?: number; isRateLimited: boolean; state: HttpRecoveryState };

export interface HttpRecoveryFsmOptions {
  maxRetries?: number;
  maxTokenRefreshes?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Optional deterministic RNG in [0, 1) for unit tests. */
  random?: () => number;
}

export interface HttpRecoveryEvent {
  statusCode?: number;
  retryAfterMs?: number | null;
  throughRelay: boolean;
  canRefreshToken?: boolean;
}

export const DEFAULT_PROACTIVE_REFRESH_RATIO = 0.8;
const MIN_PROACTIVE_REFRESH_DELAY_MS = 5_000;
const MAX_PROACTIVE_REFRESH_DELAY_MS = 6 * 60 * 60 * 1_000;

function decodeBase64UrlToString(segment: string): string | null {
  try {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + "=".repeat(padLen);
    if (typeof atob === "function") {
      return atob(padded);
    }
    if (typeof Buffer !== "undefined") {
      return Buffer.from(padded, "base64").toString("utf8");
    }
    return null;
  } catch {
    return null;
  }
}

function parseJwtExpMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const decoded = decodeBase64UrlToString(parts[1]);
  if (!decoded) return null;
  try {
    const payload = JSON.parse(decoded) as { exp?: unknown };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 1_000_000_000) {
      return payload.exp > 1e12 ? payload.exp : payload.exp * 1_000;
    }
  } catch {
    return null;
  }
  return null;
}

function parseNumericExpiryMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Hex unix timestamp (e.g. nginx secure_link / cloudfront)
  if (/^[0-9a-f]{8}$/i.test(trimmed) && /[a-f]/i.test(trimmed)) {
    const sec = Number.parseInt(trimmed, 16);
    if (Number.isFinite(sec) && sec > 1_500_000_000 && sec < 4_102_444_800) {
      return sec * 1_000;
    }
  }
  if (/^\d{10,13}$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && n > 1_500_000_000) {
      return trimmed.length >= 13 ? n : n * 1_000;
    }
  }
  return null;
}

/**
 * Parse a signed stream URL's expiration timestamp (epoch ms) from:
 * - Query parameters (`exp`, `expires`, `Expires`, `e`, `validto`, `token` JWT)
 * - Path segments containing a JWT (`eyJ...`)
 * - AWS SigV4 (`X-Amz-Date` + `X-Amz-Expires`)
 */
export function parseSignedUrlExpiryMs(rawUrl: string): number | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, "https://local.invalid");
  } catch {
    return null;
  }

  // 1. AWS SigV4: X-Amz-Date (YYYYMMDDTHHMMSSZ) + X-Amz-Expires (seconds)
  const amzDate = parsed.searchParams.get("X-Amz-Date") ?? parsed.searchParams.get("x-amz-date");
  const amzExpires = parsed.searchParams.get("X-Amz-Expires") ?? parsed.searchParams.get("x-amz-expires");
  if (amzDate && amzExpires && /^\d+$/.test(amzExpires)) {
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(amzDate.trim());
    if (m) {
      const issuedMs = Date.UTC(
        Number(m[1]),
        Number(m[2]) - 1,
        Number(m[3]),
        Number(m[4]),
        Number(m[5]),
        Number(m[6])
      );
      if (Number.isFinite(issuedMs)) {
        return issuedMs + Number(amzExpires) * 1_000;
      }
    }
  }

  // 2. Direct expiry query params
  const expiryKeys = ["exp", "expires", "Expires", "expire", "e", "validto", "Policy-Expires"];
  for (let i = 0; i < expiryKeys.length; i += 1) {
    const val = parsed.searchParams.get(expiryKeys[i]);
    if (!val) continue;
    const ms = parseNumericExpiryMs(val);
    if (ms !== null) return ms;
  }

  // 3. JWT in query params or path segments
  for (const [, val] of parsed.searchParams.entries()) {
    if (val.includes(".")) {
      const jwtExp = parseJwtExpMs(val);
      if (jwtExp !== null) return jwtExp;
    }
  }

  const segments = parsed.pathname.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.includes(".") && seg.length > 20) {
      const jwtExp = parseJwtExpMs(seg);
      if (jwtExp !== null) return jwtExp;
    }
  }

  return null;
}

/**
 * Compute how many milliseconds to wait before proactively refreshing a signed URL
 * at **80% TTL** (`0.8 * (expiresAt - issuedAt)`).
 * Returns `null` if the URL has no parseable expiry or is already expired.
 */
export function computeProactiveRefreshDelayMs(
  rawUrl: string,
  issuedAtMs: number,
  nowMs = Date.now(),
  ratio = DEFAULT_PROACTIVE_REFRESH_RATIO
): number | null {
  const expiresAtMs = parseSignedUrlExpiryMs(rawUrl);
  if (expiresAtMs === null) return null;
  const totalTtlMs = expiresAtMs - issuedAtMs;
  if (totalTtlMs <= 0) return null;
  const targetAtMs = issuedAtMs + Math.floor(totalTtlMs * Math.max(0.1, Math.min(0.95, ratio)));
  const delayMs = targetAtMs - nowMs;
  if (delayMs <= 0) return MIN_PROACTIVE_REFRESH_DELAY_MS;
  return Math.min(MAX_PROACTIVE_REFRESH_DELAY_MS, Math.max(MIN_PROACTIVE_REFRESH_DELAY_MS, delayMs));
}

export class HttpRecoveryFSM {
  private readonly maxRetries: number;
  private readonly maxTokenRefreshes: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly random: () => number;

  private _state: HttpRecoveryState = "idle";
  private retries = 0;
  private tokenRefreshes = 0;

  constructor(options: HttpRecoveryFsmOptions = {}) {
    this.maxRetries = Math.max(1, options.maxRetries ?? 3);
    this.maxTokenRefreshes = Math.max(0, options.maxTokenRefreshes ?? 2);
    this.baseBackoffMs = Math.max(100, options.baseBackoffMs ?? 400);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 15_000);
    this.random = options.random ?? (() => Math.random());
  }

  get state(): HttpRecoveryState {
    return this._state;
  }

  get retryCount(): number {
    return this.retries;
  }

  get tokenRefreshCount(): number {
    return this.tokenRefreshes;
  }

  /** Reset FSM after a clean recovery / successful segment load. */
  recordSuccess(): void {
    this._state = "idle";
    this.retries = 0;
  }

  /** Full reset when switching to a new stream or server. */
  reset(): void {
    this._state = "idle";
    this.retries = 0;
    this.tokenRefreshes = 0;
  }

  private computeJitteredBackoff(attempt: number, retryAfterMs?: number | null): number {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, Math.max(0, attempt - 1)));
    // Full jitter in [0.75, 1.25] around exponential delay
    const jitterFactor = 0.75 + this.random() * 0.5;
    const jittered = Math.min(this.maxBackoffMs, Math.max(200, Math.round(exp * jitterFactor)));
    if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return Math.min(this.maxBackoffMs, Math.max(jittered, Math.round(retryAfterMs)));
    }
    return jittered;
  }

  /** Transition the FSM on an HTTP or network error event. */
  onError(event: HttpRecoveryEvent): HttpRecoveryAction {
    const { statusCode, retryAfterMs, throughRelay, canRefreshToken = true } = event;

    // 1. Direct CORS/401/403/network failure before trying the relay -> switch to relay first
    if (!throughRelay && (statusCode === undefined || statusCode === 0 || statusCode === 401 || statusCode === 403 || statusCode >= 500)) {
      this._state = "relay_fallback";
      return { type: "switch-relay", state: this._state };
    }

    // 2. Auth / expired signed URL (401 / 403 / 410) -> bounded token refresh
    if (statusCode === 401 || statusCode === 403 || statusCode === 410) {
      if (canRefreshToken && this.tokenRefreshes < this.maxTokenRefreshes) {
        this.tokenRefreshes += 1;
        this._state = "refreshing_token";
        return {
          type: "refresh-token",
          statusCode,
          state: this._state,
        };
      }
      this._state = "exhausted";
      return {
        type: "escalate",
        statusCode,
        isRateLimited: false,
        state: this._state,
      };
    }

    // 3. Rate limiting (429) -> honor Retry-After + jittered backoff up to maxRetries
    if (statusCode === 429) {
      if (this.retries < this.maxRetries) {
        this.retries += 1;
        this._state = "retrying";
        return {
          type: "retry",
          delayMs: this.computeJitteredBackoff(this.retries, retryAfterMs ?? 2_000),
          attempt: this.retries,
          state: this._state,
        };
      }
      this._state = "exhausted";
      return {
        type: "escalate",
        statusCode: 429,
        isRateLimited: true,
        state: this._state,
      };
    }

    // 4. Deterministic non-recoverable 4xx (400, 404, 415, etc.) -> escalate immediately
    if (
      typeof statusCode === "number" &&
      statusCode >= 400 &&
      statusCode < 500 &&
      statusCode !== 408
    ) {
      this._state = "exhausted";
      return {
        type: "escalate",
        statusCode,
        isRateLimited: false,
        state: this._state,
      };
    }

    // 5. Transient 5xx, 408 timeout, or network drop (undefined/0) -> bounded jittered retry
    if (this.retries < this.maxRetries) {
      this.retries += 1;
      this._state = "retrying";
      return {
        type: "retry",
        delayMs: this.computeJitteredBackoff(this.retries, retryAfterMs),
        attempt: this.retries,
        state: this._state,
      };
    }

    this._state = "exhausted";
    return {
      type: "escalate",
      statusCode,
      isRateLimited: false,
      state: this._state,
    };
  }
}
