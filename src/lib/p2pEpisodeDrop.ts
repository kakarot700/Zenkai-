// ─────────────────────────────────────────────────────────────
//  Zero-Server Local-Network P2P Episode Drop ("AirDrop for Anime")
//
//  Transfers anime episodes peer-to-peer over WebRTC RTCDataChannel
//  with manual/QR-friendly SDP offer/answer exchange (zero signaling
//  server). Includes chunked binary framing, per-chunk & whole-file
//  SHA-256 verification (with pure-JS fallback for non-secure LAN
//  contexts and Chrome 64+), bufferedAmount backpressure flow control,
//  progress reporting, cancellation, and Blob / streaming assembly.
// ─────────────────────────────────────────────────────────────

export const P2P_PROTOCOL_VERSION = 1;
export const P2P_DATA_CHANNEL_LABEL = "zenkai-episode-drop";
export const P2P_DEFAULT_CHUNK_BYTES = 16 * 1024; // 16 KB (safe across all WebRTC stacks)
export const P2P_DEFAULT_HIGH_WATER_MARK = 256 * 1024; // 256 KB
export const P2P_DEFAULT_LOW_WATER_MARK = 64 * 1024; // 64 KB
export const P2P_DEFAULT_ICE_GATHER_TIMEOUT_MS = 5000;

const FRAME_MAGIC = 0x5a4b; // "ZK"
const FLAG_HAS_CHUNK_SHA256 = 0x01;
const FRAME_HEADER_BASE_BYTES = 8; // [2B magic][1B flags][1B reserved][4B chunkIndex]
const SHA256_BYTES = 32;

// ── Public Types ──────────────────────────────────────────────

export interface P2PEpisodeMetadata {
  transferId: string;
  animeId: string;
  episodeNumber: number;
  title: string;
  filename: string;
  mimeType: string;
  totalBytes: number;
  chunkSize: number;
  totalChunks: number;
  fileSha256: string;
  perChunkHash: boolean;
}

export interface P2PSignalPayload {
  v: 1;
  type: "offer" | "answer";
  sdp: string;
  meta?: Pick<
    P2PEpisodeMetadata,
    "animeId" | "episodeNumber" | "title" | "filename" | "totalBytes"
  >;
}

export type P2PTransferState =
  | "idle"
  | "gathering"
  | "waiting-peer"
  | "connecting"
  | "handshaking"
  | "transferring"
  | "verifying"
  | "completed"
  | "cancelled"
  | "failed";

export interface P2PTransferProgress {
  state: P2PTransferState;
  bytesTransferred: number;
  totalBytes: number;
  chunksTransferred: number;
  totalChunks: number;
  percent: number;
}

export interface P2PReceiveResult {
  metadata: P2PEpisodeMetadata;
  blob: Blob | null;
  sha256: string;
  verified: boolean;
}

// ── Injectable WebRTC / Crypto Interfaces for Testing ─────────

export interface RTCDataChannelLike {
  readonly label: string;
  readonly readyState: "connecting" | "open" | "closing" | "closed";
  binaryType: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  onopen: ((ev?: unknown) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: string | ArrayBuffer | ArrayBufferView }) => void) | null;
  onbufferedamountlow: ((ev?: unknown) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(): void;
}

export interface RTCSessionDescriptionLike {
  type: "offer" | "answer";
  sdp: string;
}

export interface RTCPeerConnectionLike {
  readonly iceGatheringState: "new" | "gathering" | "complete";
  readonly localDescription: RTCSessionDescriptionLike | null;
  onicegatheringstatechange: ((ev?: unknown) => void) | null;
  onicecandidate: ((ev: { candidate: unknown | null }) => void) | null;
  ondatachannel: ((ev: { channel: RTCDataChannelLike }) => void) | null;
  onconnectionstatechange?: ((ev?: unknown) => void) | null;
  createDataChannel(label: string, init?: { ordered?: boolean }): RTCDataChannelLike;
  createOffer(): Promise<RTCSessionDescriptionLike>;
  createAnswer(): Promise<RTCSessionDescriptionLike>;
  setLocalDescription(desc: RTCSessionDescriptionLike): Promise<void>;
  setRemoteDescription(desc: RTCSessionDescriptionLike): Promise<void>;
  close(): void;
}

export interface P2PCommonOptions {
  /** Zero-server LAN default: empty iceServers (host/mDNS candidates only). */
  iceServers?: RTCIceServer[];
  iceGatherTimeoutMs?: number;
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnectionLike;
  sha256?: (data: Uint8Array) => Promise<Uint8Array>;
  onProgress?: (progress: P2PTransferProgress) => void;
  onStateChange?: (state: P2PTransferState) => void;
}

export interface P2PSenderOptions extends P2PCommonOptions {
  chunkSize?: number;
  highWaterMark?: number;
  lowWaterMark?: number;
  perChunkHash?: boolean;
}

export interface P2PReceiverOptions extends P2PCommonOptions {
  /** Assemble received chunks into a Blob upon completion. Default: true */
  assembleBlob?: boolean;
  /** Optional streaming callback invoked for every verified chunk in order. */
  onChunk?: (chunk: Uint8Array, index: number, totalChunks: number) => void;
  /** Optional hook to inspect/reject incoming metadata before transfer starts. */
  onMetadata?: (meta: P2PEpisodeMetadata) => boolean | void | Promise<boolean | void>;
}

export interface P2PEpisodeInput {
  transferId?: string;
  animeId: string;
  episodeNumber: number;
  title: string;
  filename: string;
  mimeType?: string;
  data: Uint8Array | ArrayBuffer | Blob;
}

export interface P2PSenderSession {
  readonly state: P2PTransferState;
  createOffer(): Promise<{ payload: P2PSignalPayload; encoded: string; metadata: P2PEpisodeMetadata }>;
  acceptAnswer(answerOrEncoded: P2PSignalPayload | string): Promise<void>;
  waitForCompletion(): Promise<{ metadata: P2PEpisodeMetadata; verified: boolean }>;
  cancel(reason?: string): void;
  close(): void;
}

export interface P2PReceiverSession {
  readonly state: P2PTransferState;
  acceptOffer(offerOrEncoded: P2PSignalPayload | string): Promise<{ payload: P2PSignalPayload; encoded: string }>;
  waitForCompletion(): Promise<P2PReceiveResult>;
  cancel(reason?: string): void;
  close(): void;
}

// ── Control Message Protocol ──────────────────────────────────

type ControlMessage =
  | { kind: "meta"; meta: P2PEpisodeMetadata }
  | { kind: "accept"; transferId: string }
  | { kind: "complete"; transferId: string; fileSha256: string }
  | { kind: "verified"; transferId: string; ok: boolean; error?: string }
  | { kind: "cancel"; transferId: string; reason?: string };

// ── Pure-JS SHA-256 (FIPS 180-4) + WebCrypto Wrapper ──────────

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Incremental pure-JS SHA-256 hasher (zero dependencies, Chrome 64+ safe,
 * works over non-HTTPS local Wi-Fi where `crypto.subtle` is unavailable).
 */
export class IncrementalSha256 {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly buffer = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private bufferLen = 0;
  private totalBytes = 0;

  update(data: Uint8Array): this {
    let offset = 0;
    const len = data.length;
    this.totalBytes += len;

    if (this.bufferLen > 0) {
      const need = 64 - this.bufferLen;
      if (len < need) {
        this.buffer.set(data, this.bufferLen);
        this.bufferLen += len;
        return this;
      }
      this.buffer.set(data.subarray(0, need), this.bufferLen);
      this.compress(this.buffer, 0);
      this.bufferLen = 0;
      offset = need;
    }

    while (offset + 64 <= len) {
      this.compress(data, offset);
      offset += 64;
    }

    if (offset < len) {
      this.buffer.set(data.subarray(offset), 0);
      this.bufferLen = len - offset;
    }
    return this;
  }

  digest(): Uint8Array {
    const padLen = this.bufferLen < 56 ? 56 - this.bufferLen : 120 - this.bufferLen;
    const tail = new Uint8Array(padLen + 8);
    tail[0] = 0x80;

    // 64-bit big-endian bit length (safe up to 2^53 - 1 bits = ~1 PB)
    const totalBitsHigh = Math.floor((this.totalBytes * 8) / 0x100000000);
    const totalBitsLow = (this.totalBytes * 8) >>> 0;
    const dv = new DataView(tail.buffer);
    dv.setUint32(padLen, totalBitsHigh, false);
    dv.setUint32(padLen + 4, totalBitsLow, false);

    this.update(tail);

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i += 1) {
      outView.setUint32(i * 4, this.h[i], false);
    }
    return out;
  }

  private compress(block: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] =
        ((block[j] << 24) |
          (block[j + 1] << 16) |
          (block[j + 2] << 8) |
          block[j + 3]) >>>
        0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h[0];
    let b = this.h[1];
    let c = this.h[2];
    let d = this.h[3];
    let e = this.h[4];
    let f = this.h[5];
    let g = this.h[6];
    let hh = this.h[7];

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0] + a) >>> 0;
    this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0;
    this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
    this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0;
    this.h[7] = (this.h[7] + hh) >>> 0;
  }
}

export function sha256Pure(data: Uint8Array): Uint8Array {
  return new IncrementalSha256().update(data).digest();
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const hex = bytes[i].toString(16);
    out += hex.length === 1 ? "0" + hex : hex;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Computes SHA-256 using `crypto.subtle.digest("SHA-256", ...)` when available
 * in secure contexts, falling back to `sha256Pure` in non-secure LAN contexts
 * or older WebViews.
 */
export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoObj && cryptoObj.subtle && typeof cryptoObj.subtle.digest === "function") {
    try {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      const buf = await cryptoObj.subtle.digest("SHA-256", copy.buffer);
      return new Uint8Array(buf);
    } catch {
      // Fallback to pure-JS SHA-256
    }
  }
  return sha256Pure(data);
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(data));
}

// ── Compact QR-Friendly Signal Payload Codec ──────────────────

function utf8ToBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const BufferCtor = (globalThis as unknown as { Buffer?: typeof Buffer }).Buffer;
  let b64: string;
  if (BufferCtor && typeof BufferCtor.from === "function") {
    b64 = BufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  } else {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    b64 = btoa(binary);
  }
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToUtf8(encoded: string): string {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  const full = mod === 0 ? padded : padded + "====".slice(mod);
  const BufferCtor = (globalThis as unknown as { Buffer?: typeof Buffer }).Buffer;
  let bytes: Uint8Array;
  if (BufferCtor && typeof BufferCtor.from === "function") {
    const buf = BufferCtor.from(full, "base64");
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } else {
    const binary = atob(full);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
  }
  return new TextDecoder().decode(bytes);
}

export function encodeSignalPayload(payload: P2PSignalPayload): string {
  return "ZKP2P1." + utf8ToBase64Url(JSON.stringify(payload));
}

export function decodeSignalPayload(raw: string): P2PSignalPayload {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Empty P2P signal payload.");
  }
  const trimmed = raw.trim();
  const body = trimmed.indexOf("ZKP2P1.") === 0 ? trimmed.slice(7) : trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlToUtf8(body));
  } catch {
    throw new Error("Invalid P2P signal payload encoding.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Malformed P2P signal payload.");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== P2P_PROTOCOL_VERSION) {
    throw new Error("Unsupported P2P signal protocol version.");
  }
  if (obj.type !== "offer" && obj.type !== "answer") {
    throw new Error("Invalid P2P signal type.");
  }
  if (typeof obj.sdp !== "string" || !obj.sdp.trim()) {
    throw new Error("Missing SDP in P2P signal payload.");
  }
  return obj as unknown as P2PSignalPayload;
}

// ── Binary Chunk Framing ──────────────────────────────────────

export function encodeChunkFrame(
  chunkIndex: number,
  payload: Uint8Array,
  chunkSha256?: Uint8Array | null
): Uint8Array {
  const hasHash = Boolean(chunkSha256 && chunkSha256.length === SHA256_BYTES);
  const headerLen = FRAME_HEADER_BASE_BYTES + (hasHash ? SHA256_BYTES : 0);
  const frame = new Uint8Array(headerLen + payload.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint16(0, FRAME_MAGIC, false);
  view.setUint8(2, hasHash ? FLAG_HAS_CHUNK_SHA256 : 0);
  view.setUint8(3, 0);
  view.setUint32(4, chunkIndex >>> 0, false);
  if (hasHash && chunkSha256) {
    frame.set(chunkSha256, FRAME_HEADER_BASE_BYTES);
  }
  frame.set(payload, headerLen);
  return frame;
}

export function decodeChunkFrame(raw: Uint8Array): {
  chunkIndex: number;
  chunkSha256: Uint8Array | null;
  payload: Uint8Array;
} {
  if (raw.byteLength < FRAME_HEADER_BASE_BYTES) {
    throw new Error("Truncated P2P chunk frame.");
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const magic = view.getUint16(0, false);
  if (magic !== FRAME_MAGIC) {
    throw new Error("Invalid P2P chunk frame header.");
  }
  const flags = view.getUint8(2);
  const chunkIndex = view.getUint32(4, false);
  const hasHash = (flags & FLAG_HAS_CHUNK_SHA256) !== 0;
  const headerLen = FRAME_HEADER_BASE_BYTES + (hasHash ? SHA256_BYTES : 0);
  if (raw.byteLength < headerLen) {
    throw new Error("Truncated P2P chunk hash header.");
  }
  const chunkSha256 = hasHash
    ? raw.subarray(FRAME_HEADER_BASE_BYTES, FRAME_HEADER_BASE_BYTES + SHA256_BYTES)
    : null;
  const payload = raw.subarray(headerLen);
  return { chunkIndex, chunkSha256, payload };
}

// ── Internal Helpers ──────────────────────────────────────────

function defaultCreatePeerConnection(config: RTCConfiguration): RTCPeerConnectionLike {
  if (typeof RTCPeerConnection === "undefined") {
    throw new Error("WebRTC RTCPeerConnection is not supported in this browser.");
  }
  return new RTCPeerConnection(config) as unknown as RTCPeerConnectionLike;
}

function waitForIceGatheringComplete(
  pc: RTCPeerConnectionLike,
  timeoutMs: number
): Promise<void> {
  if (pc.iceGatheringState === "complete") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(finish, Math.max(50, timeoutMs));

    const prevStateHandler = pc.onicegatheringstatechange;
    pc.onicegatheringstatechange = (ev) => {
      if (prevStateHandler) prevStateHandler(ev);
      if (pc.iceGatheringState === "complete") {
        finish();
      }
    };

    const prevCandHandler = pc.onicecandidate;
    pc.onicecandidate = (ev) => {
      if (prevCandHandler) prevCandHandler(ev);
      if (!ev || ev.candidate === null) {
        finish();
      }
    };
  });
}

function toUint8Array(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

async function normalizeInputBytes(
  data: Uint8Array | ArrayBuffer | Blob
): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    const buf = await data.arrayBuffer();
    return new Uint8Array(buf);
  }
  throw new Error("Unsupported episode data input.");
}

function generateTransferId(): string {
  const rand = Math.floor(Math.random() * 0x100000000).toString(16);
  return "drop-" + Date.now().toString(36) + "-" + rand;
}

function waitForBufferedAmountLow(
  channel: RTCDataChannelLike,
  highWaterMark: number,
  isCancelled: () => boolean
): Promise<void> {
  if (channel.bufferedAmount <= highWaterMark) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (isCancelled()) {
      reject(new Error("Transfer cancelled."));
      return;
    }
    if (channel.readyState !== "open") {
      reject(new Error("Data channel closed during backpressure wait."));
      return;
    }

    let settled = false;
    const cleanup = () => {
      if (channel.onbufferedamountlow === onLow) {
        channel.onbufferedamountlow = null;
      }
    };
    const onLow = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (isCancelled()) {
        reject(new Error("Transfer cancelled."));
      } else {
        resolve();
      }
    };
    channel.onbufferedamountlow = onLow;

    // Re-check in case bufferedAmount drained before handler attachment
    if (channel.bufferedAmount <= highWaterMark) {
      onLow();
    }
  });
}

// ── Sender Session ────────────────────────────────────────────

export function createP2PEpisodeSender(
  input: P2PEpisodeInput,
  options: P2PSenderOptions = {}
): P2PSenderSession {
  const chunkSize = Math.max(1024, options.chunkSize || P2P_DEFAULT_CHUNK_BYTES);
  const highWaterMark = Math.max(chunkSize, options.highWaterMark || P2P_DEFAULT_HIGH_WATER_MARK);
  const lowWaterMark = Math.min(
    highWaterMark,
    Math.max(1024, options.lowWaterMark || P2P_DEFAULT_LOW_WATER_MARK)
  );
  const perChunkHash = options.perChunkHash !== undefined ? options.perChunkHash : true;
  const iceGatherTimeoutMs =
    options.iceGatherTimeoutMs !== undefined
      ? options.iceGatherTimeoutMs
      : P2P_DEFAULT_ICE_GATHER_TIMEOUT_MS;
  const createPc = options.createPeerConnection || defaultCreatePeerConnection;
  const hashFn = options.sha256 || sha256Bytes;

  let currentState: P2PTransferState = "idle";
  let cancelled = false;
  let pc: RTCPeerConnectionLike | null = null;
  let channel: RTCDataChannelLike | null = null;
  let sourceBytes: Uint8Array | null = null;
  let metadata: P2PEpisodeMetadata | null = null;
  let completionResolve: ((res: { metadata: P2PEpisodeMetadata; verified: boolean }) => void) | null =
    null;
  let completionReject: ((err: Error) => void) | null = null;
  const completionPromise = new Promise<{ metadata: P2PEpisodeMetadata; verified: boolean }>(
    (resolve, reject) => {
      completionResolve = resolve;
      completionReject = reject;
    }
  );
  // Prevent unhandled rejection if caller cancels before awaiting waitForCompletion()
  completionPromise.catch(() => {});

  function setState(next: P2PTransferState): void {
    if (currentState === next) return;
    currentState = next;
    if (options.onStateChange) {
      try {
        options.onStateChange(next);
      } catch {
        // Ignore callback error
      }
    }
  }

  function emitProgress(bytesTransferred: number, chunksTransferred: number): void {
    if (!options.onProgress || !metadata) return;
    const totalBytes = metadata.totalBytes;
    const totalChunks = metadata.totalChunks;
    const percent =
      totalBytes > 0
        ? Math.min(100, Math.round((bytesTransferred / totalBytes) * 100))
        : currentState === "completed"
          ? 100
          : 0;
    try {
      options.onProgress({
        state: currentState,
        bytesTransferred,
        totalBytes,
        chunksTransferred,
        totalChunks,
        percent,
      });
    } catch {
      // Ignore callback error
    }
  }

  function fail(message: string): void {
    if (currentState === "completed" || currentState === "cancelled" || currentState === "failed") {
      return;
    }
    setState("failed");
    if (completionReject) completionReject(new Error(message));
  }

  async function streamChunks(): Promise<void> {
    if (!channel || !sourceBytes || !metadata) return;
    setState("transferring");
    const totalChunks = metadata.totalChunks;
    let bytesSent = 0;

    for (let idx = 0; idx < totalChunks; idx += 1) {
      if (cancelled) return;
      if (channel.readyState !== "open") {
        fail("Data channel closed before transfer completed.");
        return;
      }

      if (channel.bufferedAmount > highWaterMark) {
        await waitForBufferedAmountLow(channel, highWaterMark, () => cancelled);
      }
      if (cancelled) return;

      const start = idx * chunkSize;
      const end = Math.min(start + chunkSize, sourceBytes.byteLength);
      const slice = sourceBytes.subarray(start, end);
      const chunkHash = perChunkHash ? await hashFn(slice) : null;
      if (cancelled) return;

      const frame = encodeChunkFrame(idx, slice, chunkHash);
      channel.send(frame);
      bytesSent += slice.byteLength;
      emitProgress(bytesSent, idx + 1);
    }

    if (cancelled) return;
    setState("verifying");
    const doneMsg: ControlMessage = {
      kind: "complete",
      transferId: metadata.transferId,
      fileSha256: metadata.fileSha256,
    };
    channel.send(JSON.stringify(doneMsg));
  }

  function wireChannel(dc: RTCDataChannelLike): void {
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = lowWaterMark;

    dc.onopen = () => {
      if (cancelled || !metadata) return;
      setState("handshaking");
      const metaMsg: ControlMessage = { kind: "meta", meta: metadata };
      dc.send(JSON.stringify(metaMsg));
    };

    dc.onmessage = (ev) => {
      if (cancelled || typeof ev.data !== "string") return;
      let msg: ControlMessage;
      try {
        msg = JSON.parse(ev.data) as ControlMessage;
      } catch {
        return;
      }
      if (msg.kind === "accept") {
        streamChunks().catch((err) => {
          fail(err instanceof Error ? err.message : "Failed sending episode chunks.");
        });
      } else if (msg.kind === "verified") {
        if (msg.ok && metadata) {
          setState("completed");
          emitProgress(metadata.totalBytes, metadata.totalChunks);
          if (completionResolve) completionResolve({ metadata, verified: true });
        } else {
          fail(msg.error || "Receiver SHA-256 verification failed.");
        }
      } else if (msg.kind === "cancel") {
        cancelled = true;
        setState("cancelled");
        if (completionReject) {
          completionReject(new Error(msg.reason || "Transfer cancelled by receiver."));
        }
      }
    };

    dc.onerror = () => {
      fail("WebRTC data channel error.");
    };

    dc.onclose = () => {
      if (
        currentState !== "completed" &&
        currentState !== "cancelled" &&
        currentState !== "failed"
      ) {
        fail("WebRTC data channel closed unexpectedly.");
      }
    };
  }

  return {
    get state(): P2PTransferState {
      return currentState;
    },

    async createOffer() {
      if (cancelled) throw new Error("Transfer was cancelled.");
      setState("gathering");

      sourceBytes = await normalizeInputBytes(input.data);
      const fileHashBytes = await hashFn(sourceBytes);
      const fileSha256 = bytesToHex(fileHashBytes);
      const totalBytes = sourceBytes.byteLength;
      const totalChunks = totalBytes === 0 ? 0 : Math.ceil(totalBytes / chunkSize);

      metadata = {
        transferId: input.transferId || generateTransferId(),
        animeId: input.animeId,
        episodeNumber: input.episodeNumber,
        title: input.title,
        filename: input.filename,
        mimeType: input.mimeType || "video/mp4",
        totalBytes,
        chunkSize,
        totalChunks,
        fileSha256,
        perChunkHash,
      };

      pc = createPc({ iceServers: options.iceServers || [] });
      channel = pc.createDataChannel(P2P_DATA_CHANNEL_LABEL, { ordered: true });
      wireChannel(channel);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(pc, iceGatherTimeoutMs);

      const finalDesc = pc.localDescription || offer;
      const payload: P2PSignalPayload = {
        v: P2P_PROTOCOL_VERSION,
        type: "offer",
        sdp: finalDesc.sdp,
        meta: {
          animeId: metadata.animeId,
          episodeNumber: metadata.episodeNumber,
          title: metadata.title,
          filename: metadata.filename,
          totalBytes: metadata.totalBytes,
        },
      };

      setState("waiting-peer");
      return {
        payload,
        encoded: encodeSignalPayload(payload),
        metadata,
      };
    },

    async acceptAnswer(answerOrEncoded: P2PSignalPayload | string) {
      if (!pc) throw new Error("Must call createOffer() before acceptAnswer().");
      if (cancelled) throw new Error("Transfer was cancelled.");
      const payload =
        typeof answerOrEncoded === "string"
          ? decodeSignalPayload(answerOrEncoded)
          : answerOrEncoded;
      if (payload.type !== "answer") {
        throw new Error("Expected an answer payload.");
      }
      setState("connecting");
      await pc.setRemoteDescription({ type: "answer", sdp: payload.sdp });
    },

    waitForCompletion() {
      return completionPromise;
    },

    cancel(reason = "Cancelled by sender") {
      if (cancelled || currentState === "completed") return;
      cancelled = true;
      setState("cancelled");
      if (channel && channel.readyState === "open" && metadata) {
        try {
          const msg: ControlMessage = {
            kind: "cancel",
            transferId: metadata.transferId,
            reason,
          };
          channel.send(JSON.stringify(msg));
        } catch {
          // Ignore send failure during cancel
        }
      }
      if (completionReject) completionReject(new Error(reason));
      this.close();
    },

    close() {
      if (channel) {
        try {
          channel.close();
        } catch {
          // Ignore
        }
        channel = null;
      }
      if (pc) {
        try {
          pc.close();
        } catch {
          // Ignore
        }
        pc = null;
      }
    },
  };
}

// ── Receiver Session ──────────────────────────────────────────

export function createP2PEpisodeReceiver(
  options: P2PReceiverOptions = {}
): P2PReceiverSession {
  const assembleBlob = options.assembleBlob !== undefined ? options.assembleBlob : true;
  const iceGatherTimeoutMs =
    options.iceGatherTimeoutMs !== undefined
      ? options.iceGatherTimeoutMs
      : P2P_DEFAULT_ICE_GATHER_TIMEOUT_MS;
  const createPc = options.createPeerConnection || defaultCreatePeerConnection;
  const hashFn = options.sha256 || sha256Bytes;

  let currentState: P2PTransferState = "idle";
  let cancelled = false;
  let pc: RTCPeerConnectionLike | null = null;
  let channel: RTCDataChannelLike | null = null;
  let metadata: P2PEpisodeMetadata | null = null;
  let expectedIndex = 0;
  let bytesReceived = 0;
  const receivedChunks: Uint8Array[] = [];
  let wholeFileHasher = new IncrementalSha256();
  let messageChain: Promise<void> = Promise.resolve();

  let completionResolve: ((res: P2PReceiveResult) => void) | null = null;
  let completionReject: ((err: Error) => void) | null = null;
  const completionPromise = new Promise<P2PReceiveResult>((resolve, reject) => {
    completionResolve = resolve;
    completionReject = reject;
  });
  completionPromise.catch(() => {});

  function setState(next: P2PTransferState): void {
    if (currentState === next) return;
    currentState = next;
    if (options.onStateChange) {
      try {
        options.onStateChange(next);
      } catch {
        // Ignore callback error
      }
    }
  }

  function emitProgress(): void {
    if (!options.onProgress || !metadata) return;
    const percent =
      metadata.totalBytes > 0
        ? Math.min(100, Math.round((bytesReceived / metadata.totalBytes) * 100))
        : currentState === "completed"
          ? 100
          : 0;
    try {
      options.onProgress({
        state: currentState,
        bytesTransferred: bytesReceived,
        totalBytes: metadata.totalBytes,
        chunksTransferred: expectedIndex,
        totalChunks: metadata.totalChunks,
        percent,
      });
    } catch {
      // Ignore
    }
  }

  function sendControl(msg: ControlMessage): void {
    if (!channel || channel.readyState !== "open") return;
    try {
      channel.send(JSON.stringify(msg));
    } catch {
      // Ignore
    }
  }

  function fail(message: string, notifyPeer = true): void {
    if (currentState === "completed" || currentState === "cancelled" || currentState === "failed") {
      return;
    }
    setState("failed");
    if (notifyPeer && metadata) {
      sendControl({
        kind: "verified",
        transferId: metadata.transferId,
        ok: false,
        error: message,
      });
    }
    if (completionReject) completionReject(new Error(message));
  }

  async function handleControlMessage(rawText: string): Promise<void> {
    if (cancelled) return;
    let msg: ControlMessage;
    try {
      msg = JSON.parse(rawText) as ControlMessage;
    } catch {
      fail("Malformed P2P control message.");
      return;
    }

    if (msg.kind === "meta") {
      metadata = msg.meta;
      expectedIndex = 0;
      bytesReceived = 0;
      receivedChunks.length = 0;
      wholeFileHasher = new IncrementalSha256();
      setState("handshaking");

      if (options.onMetadata) {
        const decision = await options.onMetadata(metadata);
        if (decision === false) {
          cancelled = true;
          setState("cancelled");
          sendControl({
            kind: "cancel",
            transferId: metadata.transferId,
            reason: "Rejected by receiver",
          });
          if (completionReject) completionReject(new Error("Rejected by receiver"));
          return;
        }
      }

      setState("transferring");
      sendControl({ kind: "accept", transferId: metadata.transferId });
    } else if (msg.kind === "complete") {
      if (!metadata) {
        fail("Received completion before metadata handshake.");
        return;
      }
      setState("verifying");

      if (expectedIndex !== metadata.totalChunks || bytesReceived !== metadata.totalBytes) {
        fail(
          "Incomplete episode transfer: expected " +
            metadata.totalBytes +
            " bytes (" +
            metadata.totalChunks +
            " chunks), received " +
            bytesReceived +
            " bytes (" +
            expectedIndex +
            " chunks)."
        );
        return;
      }

      const computedHex = bytesToHex(wholeFileHasher.digest());
      const expectedHex = (msg.fileSha256 || metadata.fileSha256 || "").toLowerCase();
      if (computedHex !== expectedHex) {
        fail("Whole-file SHA-256 mismatch: expected " + expectedHex + ", got " + computedHex + ".");
        return;
      }

      let blob: Blob | null = null;
      if (assembleBlob) {
        const blobParts = receivedChunks.map((c) => {
          const copy = new Uint8Array(c.byteLength);
          copy.set(c);
          return copy.buffer;
        });
        blob = new Blob(blobParts, { type: metadata.mimeType || "video/mp4" });
      }

      sendControl({
        kind: "verified",
        transferId: metadata.transferId,
        ok: true,
      });

      setState("completed");
      emitProgress();
      if (completionResolve) {
        completionResolve({
          metadata,
          blob,
          sha256: computedHex,
          verified: true,
        });
      }
    } else if (msg.kind === "cancel") {
      cancelled = true;
      setState("cancelled");
      if (completionReject) {
        completionReject(new Error(msg.reason || "Transfer cancelled by sender."));
      }
    }
  }

  async function handleBinaryFrame(rawBytes: Uint8Array): Promise<void> {
    if (cancelled || currentState === "failed") return;
    if (!metadata) {
      fail("Received binary chunk before metadata handshake.");
      return;
    }

    const decoded = decodeChunkFrame(rawBytes);
    if (decoded.chunkIndex !== expectedIndex) {
      fail(
        "Out-of-order chunk: expected index " + expectedIndex + ", got " + decoded.chunkIndex + "."
      );
      return;
    }

    if (decoded.chunkSha256) {
      const actualHash = await hashFn(decoded.payload);
      if (!bytesEqual(actualHash, decoded.chunkSha256)) {
        fail("Per-chunk SHA-256 verification failed at chunk " + decoded.chunkIndex + ".");
        return;
      }
    }

    // Copy payload slice so caller buffers cannot alias
    const chunkCopy = new Uint8Array(decoded.payload.byteLength);
    chunkCopy.set(decoded.payload);

    wholeFileHasher.update(chunkCopy);
    if (assembleBlob) {
      receivedChunks.push(chunkCopy);
    }
    if (options.onChunk) {
      options.onChunk(chunkCopy, decoded.chunkIndex, metadata.totalChunks);
    }

    expectedIndex += 1;
    bytesReceived += chunkCopy.byteLength;
    emitProgress();
  }

  function wireChannel(dc: RTCDataChannelLike): void {
    channel = dc;
    dc.binaryType = "arraybuffer";

    dc.onmessage = (ev) => {
      messageChain = messageChain
        .then(async () => {
          if (cancelled || currentState === "failed") return;
          if (typeof ev.data === "string") {
            await handleControlMessage(ev.data);
          } else {
            await handleBinaryFrame(toUint8Array(ev.data));
          }
        })
        .catch((err) => {
          fail(err instanceof Error ? err.message : "Error processing P2P chunk.");
        });
    };

    dc.onerror = () => {
      fail("WebRTC data channel error.", false);
    };

    dc.onclose = () => {
      if (
        currentState !== "completed" &&
        currentState !== "cancelled" &&
        currentState !== "failed"
      ) {
        fail("WebRTC data channel closed unexpectedly.", false);
      }
    };
  }

  return {
    get state(): P2PTransferState {
      return currentState;
    },

    async acceptOffer(offerOrEncoded: P2PSignalPayload | string) {
      if (cancelled) throw new Error("Transfer was cancelled.");
      const payload =
        typeof offerOrEncoded === "string"
          ? decodeSignalPayload(offerOrEncoded)
          : offerOrEncoded;
      if (payload.type !== "offer") {
        throw new Error("Expected an offer payload.");
      }

      setState("gathering");
      pc = createPc({ iceServers: options.iceServers || [] });
      pc.ondatachannel = (ev) => {
        if (ev && ev.channel) {
          wireChannel(ev.channel);
        }
      };

      await pc.setRemoteDescription({ type: "offer", sdp: payload.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGatheringComplete(pc, iceGatherTimeoutMs);

      const finalDesc = pc.localDescription || answer;
      const answerPayload: P2PSignalPayload = {
        v: P2P_PROTOCOL_VERSION,
        type: "answer",
        sdp: finalDesc.sdp,
      };

      setState("connecting");
      return {
        payload: answerPayload,
        encoded: encodeSignalPayload(answerPayload),
      };
    },

    waitForCompletion() {
      return completionPromise;
    },

    cancel(reason = "Cancelled by receiver") {
      if (cancelled || currentState === "completed") return;
      cancelled = true;
      setState("cancelled");
      if (metadata) {
        sendControl({
          kind: "cancel",
          transferId: metadata.transferId,
          reason,
        });
      }
      if (completionReject) completionReject(new Error(reason));
      this.close();
    },

    close() {
      if (channel) {
        try {
          channel.close();
        } catch {
          // Ignore
        }
        channel = null;
      }
      if (pc) {
        try {
          pc.close();
        } catch {
          // Ignore
        }
        pc = null;
      }
    },
  };
}
