// ─────────────────────────────────────────────────────────────
//  3-Tier Progressive-Enhancement Disk Sink (Zero-RAM Downloads)
//
//  Tier 1: File System Access API (`showSaveFilePicker` -> FileSystemWritableFileStream)
//          Streams directly to the user-chosen file on disk (Chromium desktop).
//  Tier 2: Origin Private File System (OPFS `FileSystemSyncAccessHandle` in Worker
//          or `createWritable` fallback). Keeps JS heap flat <= 30 MB on 350 MB+
//          episodes and exposes a disk-backed `File` on finalize with clean temp removal.
//  Tier 3: Service Worker ReadableStream pipe (`/sw-download/:id`) when neither
//          FSA nor OPFS is available.
//  Fallback: Chunked in-memory Blob sink for Chrome 64+ WebView / Node tests.
// ─────────────────────────────────────────────────────────────

export type DiskSinkTier = "fsa" | "opfs" | "sw-stream" | "memory";

export interface DiskSinkResult {
  tier: DiskSinkTier;
  filename: string;
  bytes: number;
  /** True when the file was already saved directly to the user's disk (Tier 1 FSA or Tier 3 SW). */
  savedToDisk: boolean;
  /** Disk-backed `File` (Tier 2 OPFS) or `Blob` (memory fallback), or null for direct-to-disk streams. */
  blob: Blob | null;
  /** Optional OPFS filename when persisted in OPFS. */
  opfsKey?: string;
  /** Clean up any OPFS temporary file once the user has saved or discarded the download. */
  cleanup: () => Promise<void>;
}

export interface DiskSink {
  readonly tier: DiskSinkTier;
  readonly filename: string;
  readonly mimeType: string;
  /** True when `writeAt(offset, chunk)` can seek backward to patch headers (FSA, OPFS, memory). */
  readonly supportsRandomAccess: boolean;
  readonly bytesWritten: number;
  /** Optional OPFS filename for checkpoint resume. */
  readonly opfsKey?: string;
  /** Write bytes sequentially at the current write position. */
  write(chunk: Uint8Array): Promise<void>;
  /** Write bytes at an exact byte offset. */
  writeAt(offset: number, chunk: Uint8Array): Promise<void>;
  /** Read bytes back from an exact offset if supported by this sink. */
  readAt?(offset: number, length: number): Promise<Uint8Array | null>;
  /** Flush buffered writes to disk. */
  flush?(): Promise<void>;
  /** Close/finalize the sink and return the resulting file or saved-to-disk descriptor. */
  finalize(): Promise<DiskSinkResult>;
  /** Abort and remove any temporary files. */
  abort(): Promise<void>;
}

export interface FileSystemWritableLike {
  write(
    data:
      | Uint8Array<ArrayBuffer>
      | ArrayBuffer
      | { type: "write"; position: number; data: Uint8Array<ArrayBuffer> }
  ): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

/** Narrow Uint8Array<ArrayBufferLike> to Uint8Array<ArrayBuffer> for strict TS 5.9 DOM write APIs. */
function asArrayBufferView(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
  if (chunk.buffer instanceof ArrayBuffer) {
    return chunk as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(chunk.byteLength);
  copy.set(chunk);
  return copy;
}

export interface FileSystemSyncAccessHandleLike {
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
  truncate?(newSize: number): void;
  getSize?(): number;
}

export interface FileSystemFileHandleLike {
  name?: string;
  createWritable(options?: { keepExistingData?: boolean }): Promise<FileSystemWritableLike>;
  createSyncAccessHandle?(): Promise<FileSystemSyncAccessHandleLike>;
  getFile(): Promise<File>;
}

export interface FileSystemDirectoryHandleLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandleLike>;
  removeEntry(name: string): Promise<void>;
}

export interface SaveFilePickerOptions {
  suggestedName?: string;
  types?: Array<{ description?: string; accept: Record<string, string[]> }>;
}

type WindowWithFsa = Window & {
  showSaveFilePicker?: (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandleLike>;
};

type StorageWithOpfs = StorageManager & {
  getDirectory?: () => Promise<FileSystemDirectoryHandleLike>;
};

/** Feature-detect Tier 1: File System Access API (`showSaveFilePicker`). */
export function supportsFileSystemAccess(win?: unknown): boolean {
  const target = (win ?? (typeof window !== "undefined" ? window : null)) as WindowWithFsa | null;
  if (!target || typeof target.showSaveFilePicker !== "function") return false;
  return true;
}

/** Feature-detect Tier 2: Origin Private File System (`navigator.storage.getDirectory`). */
export function supportsOpfs(nav?: unknown): boolean {
  const target = (nav ?? (typeof navigator !== "undefined" ? navigator : null)) as
    | { storage?: StorageWithOpfs }
    | null;
  return Boolean(target && target.storage && typeof target.storage.getDirectory === "function");
}

/** Feature-detect Tier 2 fast worker path (`FileSystemSyncAccessHandle`). */
export function supportsOpfsSyncAccess(): boolean {
  return (
    supportsOpfs() &&
    typeof FileSystemFileHandle !== "undefined" &&
    typeof (FileSystemFileHandle.prototype as unknown as { createSyncAccessHandle?: unknown })
      .createSyncAccessHandle === "function"
  );
}

/** Feature-detect Tier 3: Active Service Worker + ReadableStream + MessageChannel. */
export function supportsSwDownloadStream(nav?: unknown): boolean {
  const target = (nav ?? (typeof navigator !== "undefined" ? navigator : null)) as
    | { serviceWorker?: { controller?: ServiceWorker | null } }
    | null;
  return Boolean(
    target &&
      target.serviceWorker &&
      target.serviceWorker.controller &&
      typeof ReadableStream !== "undefined" &&
      typeof MessageChannel !== "undefined"
  );
}

/** Determine the highest-capability disk sink tier supported in this runtime. */
export function detectBestSinkTier(options?: {
  allowFsa?: boolean;
  win?: unknown;
  nav?: unknown;
}): DiskSinkTier {
  if (options?.allowFsa && supportsFileSystemAccess(options.win)) return "fsa";
  if (supportsOpfs(options?.nav)) return "opfs";
  if (supportsSwDownloadStream(options?.nav)) return "sw-stream";
  return "memory";
}

/**
 * Prompt the user for a destination file handle from a click gesture (Tier 1).
 * Returns `{ handle }` on success, `{ cancelled: true }` if the user dismissed
 * the dialog, or `{ unsupported: true }` if the picker is unavailable/blocked.
 */
export async function promptSaveFileHandle(
  filename: string,
  mimeType = "video/mp4"
): Promise<
  | { status: "ok"; handle: FileSystemFileHandleLike }
  | { status: "cancelled" }
  | { status: "unsupported" }
> {
  if (!supportsFileSystemAccess()) return { status: "unsupported" };
  try {
    const picker = (window as unknown as WindowWithFsa).showSaveFilePicker!;
    const ext = filename.endsWith(".ts") ? ".ts" : ".mp4";
    const handle = await picker({
      suggestedName: filename,
      types: [
        {
          description: ext === ".mp4" ? "MP4 Video" : "MPEG-TS Video",
          accept: { [mimeType]: [ext] },
        },
      ],
    });
    return { status: "ok", handle };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return { status: "cancelled" };
    }
    return { status: "unsupported" };
  }
}

/**
 * Tier 1: File System Access API sink (`FileSystemWritableFileStream`).
 */
export async function createFsaSink(
  handle: FileSystemFileHandleLike,
  filename: string,
  mimeType = "video/mp4",
  keepExistingData = false
): Promise<DiskSink> {
  const writable = await handle.createWritable({ keepExistingData });
  let cursor = 0;
  let maxWritten = 0;
  let closed = false;

  return {
    tier: "fsa",
    filename,
    mimeType,
    supportsRandomAccess: true,
    get bytesWritten() {
      return maxWritten;
    },
    async write(chunk) {
      if (closed || !chunk.byteLength) return;
      try {
        await writable.write({ type: "write", position: cursor, data: asArrayBufferView(chunk) });
        cursor += chunk.byteLength;
        if (cursor > maxWritten) maxWritten = cursor;
      } catch (err) {
        closed = true;
        await writable.abort?.().catch(() => undefined);
        throw err;
      }
    },
    async writeAt(offset, chunk) {
      if (closed || !chunk.byteLength) return;
      try {
        await writable.write({ type: "write", position: offset, data: asArrayBufferView(chunk) });
        const end = offset + chunk.byteLength;
        if (end > maxWritten) maxWritten = end;
        if (end > cursor) cursor = end;
      } catch (err) {
        closed = true;
        await writable.abort?.().catch(() => undefined);
        throw err;
      }
    },
    async finalize() {
      if (!closed) {
        closed = true;
        await writable.close();
      }
      return {
        tier: "fsa",
        filename,
        bytes: maxWritten,
        savedToDisk: true,
        blob: null,
        cleanup: async () => undefined,
      };
    },
    async abort() {
      if (closed) return;
      closed = true;
      try {
        if (writable.abort) await writable.abort();
        else await writable.close();
      } catch {
        // ignore cleanup error
      }
    },
  };
}

/** Sanitize a unique OPFS temp filename. */
export function makeOpfsTempKey(prefix = "zenkai-dl"): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}.tmp`;
}

/** Remove a temp file from OPFS safely. */
export async function removeOpfsTempFile(
  opfsKey: string,
  dirOverride?: FileSystemDirectoryHandleLike
): Promise<void> {
  try {
    const dir =
      dirOverride ??
      (supportsOpfs()
        ? await (navigator.storage as StorageWithOpfs).getDirectory!()
        : null);
    if (!dir) return;
    await dir.removeEntry(opfsKey);
  } catch {
    // already deleted or unavailable
  }
}

/** Open an existing OPFS temp file as a disk-backed `File` (0 RAM copy). */
export async function readOpfsFile(
  opfsKey: string,
  dirOverride?: FileSystemDirectoryHandleLike
): Promise<File | null> {
  try {
    const dir =
      dirOverride ??
      (supportsOpfs()
        ? await (navigator.storage as StorageWithOpfs).getDirectory!()
        : null);
    if (!dir) return null;
    const handle = await dir.getFileHandle(opfsKey, { create: false });
    return await handle.getFile();
  } catch {
    return null;
  }
}

/**
 * Tier 2 (Worker Fast Path): OPFS `FileSystemSyncAccessHandle` sink.
 * Synchronous, zero-copy disk writes inside a Dedicated Web Worker.
 */
export async function createOpfsSyncSink(options: {
  filename: string;
  mimeType?: string;
  opfsKey?: string;
  keepExistingData?: boolean;
  dir?: FileSystemDirectoryHandleLike;
}): Promise<DiskSink> {
  const mimeType = options.mimeType ?? "video/mp4";
  const opfsKey = options.opfsKey ?? makeOpfsTempKey();
  const dir: FileSystemDirectoryHandleLike =
    options.dir ??
    ((await (navigator.storage as StorageWithOpfs).getDirectory!()) as unknown as FileSystemDirectoryHandleLike);
  const fileHandle = await dir.getFileHandle(opfsKey, { create: true });
  if (!fileHandle.createSyncAccessHandle) {
    throw new Error("OPFS createSyncAccessHandle is not supported in this context");
  }
  const access = await fileHandle.createSyncAccessHandle();
  if (!options.keepExistingData && access.truncate) {
    access.truncate(0);
  }
  let cursor = options.keepExistingData && access.getSize ? access.getSize() : 0;
  let maxWritten = cursor;
  let closed = false;

  return {
    tier: "opfs",
    filename: options.filename,
    mimeType,
    supportsRandomAccess: true,
    opfsKey,
    get bytesWritten() {
      return maxWritten;
    },
    async write(chunk) {
      if (closed || !chunk.byteLength) return;
      access.write(chunk, { at: cursor });
      cursor += chunk.byteLength;
      if (cursor > maxWritten) maxWritten = cursor;
    },
    async writeAt(offset, chunk) {
      if (closed || !chunk.byteLength) return;
      access.write(chunk, { at: offset });
      const end = offset + chunk.byteLength;
      if (end > maxWritten) maxWritten = end;
      if (end > cursor) cursor = end;
    },
    async readAt(offset, length) {
      if (closed || length <= 0) return new Uint8Array(0);
      const buf = new Uint8Array(length);
      const n = access.read(buf, { at: offset });
      return n === length ? buf : buf.subarray(0, n);
    },
    async flush() {
      if (!closed) access.flush();
    },
    async finalize() {
      if (!closed) {
        closed = true;
        access.flush();
        access.close();
      }
      let blob: Blob | null = null;
      try {
        blob = await fileHandle.getFile();
      } catch {
        blob = null;
      }
      return {
        tier: "opfs",
        filename: options.filename,
        bytes: maxWritten,
        savedToDisk: false,
        blob,
        opfsKey,
        cleanup: () => removeOpfsTempFile(opfsKey, dir),
      };
    },
    async abort() {
      if (!closed) {
        closed = true;
        try {
          access.close();
        } catch {
          // ignore
        }
      }
      await removeOpfsTempFile(opfsKey, dir);
    },
  };
}

/**
 * Tier 2 (Main Thread / Async Worker Fallback): OPFS `createWritable` sink.
 */
export async function createOpfsSink(options: {
  filename: string;
  mimeType?: string;
  opfsKey?: string;
  keepExistingData?: boolean;
  dir?: FileSystemDirectoryHandleLike;
}): Promise<DiskSink> {
  const mimeType = options.mimeType ?? "video/mp4";
  const opfsKey = options.opfsKey ?? makeOpfsTempKey();
  const dir: FileSystemDirectoryHandleLike =
    options.dir ??
    ((await (navigator.storage as StorageWithOpfs).getDirectory!()) as unknown as FileSystemDirectoryHandleLike);
  const fileHandle = await dir.getFileHandle(opfsKey, { create: true });

  // Prefer SyncAccessHandle automatically when running inside a Worker.
  if (typeof fileHandle.createSyncAccessHandle === "function") {
    try {
      return await createOpfsSyncSink({ ...options, opfsKey, dir });
    } catch {
      // Fall through to createWritable
    }
  }

  const writable = await fileHandle.createWritable({
    keepExistingData: options.keepExistingData === true,
  });
  let cursor = 0;
  let maxWritten = 0;
  if (options.keepExistingData) {
    try {
      const existing = await fileHandle.getFile();
      cursor = existing.size;
      maxWritten = existing.size;
    } catch {
      cursor = 0;
    }
  }
  let closed = false;

  return {
    tier: "opfs",
    filename: options.filename,
    mimeType,
    supportsRandomAccess: true,
    opfsKey,
    get bytesWritten() {
      return maxWritten;
    },
    async write(chunk) {
      if (closed || !chunk.byteLength) return;
      try {
        await writable.write({ type: "write", position: cursor, data: asArrayBufferView(chunk) });
        cursor += chunk.byteLength;
        if (cursor > maxWritten) maxWritten = cursor;
      } catch (err) {
        closed = true;
        await writable.abort?.().catch(() => undefined);
        throw err;
      }
    },
    async writeAt(offset, chunk) {
      if (closed || !chunk.byteLength) return;
      try {
        await writable.write({ type: "write", position: offset, data: asArrayBufferView(chunk) });
        const end = offset + chunk.byteLength;
        if (end > maxWritten) maxWritten = end;
        if (end > cursor) cursor = end;
      } catch (err) {
        closed = true;
        await writable.abort?.().catch(() => undefined);
        throw err;
      }
    },
    async finalize() {
      if (!closed) {
        closed = true;
        await writable.close();
      }
      const file = await fileHandle.getFile();
      return {
        tier: "opfs",
        filename: options.filename,
        bytes: file.size || maxWritten,
        savedToDisk: false,
        blob: file,
        opfsKey,
        cleanup: () => removeOpfsTempFile(opfsKey, dir),
      };
    },
    async abort() {
      if (!closed) {
        closed = true;
        try {
          if (writable.abort) await writable.abort();
          else await writable.close();
        } catch {
          // ignore
        }
      }
      await removeOpfsTempFile(opfsKey, dir);
    },
  };
}

/**
 * Tier 3: Service Worker ReadableStream download pipe (`/sw-download/:id`).
 * Streams chunks over a MessagePort with backpressure directly to the browser's
 * download manager without retaining the file in RAM.
 */
export async function createSwStreamSink(options: {
  filename: string;
  mimeType?: string;
  totalBytes?: number | null;
  controller?: { postMessage(message: unknown, transfer?: Transferable[]): void };
  triggerNavigation?: (downloadUrl: string) => void;
}): Promise<DiskSink> {
  const swController =
    options.controller ??
    (typeof navigator !== "undefined" ? navigator.serviceWorker?.controller ?? null : null);
  if (!swController || typeof MessageChannel === "undefined") {
    throw new Error("Service Worker download stream is unavailable");
  }

  const mimeType = options.mimeType ?? "video/mp4";
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const channel = new MessageChannel();
  const port = channel.port1;

  let ackResolve: (() => void) | null = null;
  let cancelled = false;
  let closed = false;
  let bytesWritten = 0;

  const readyPromise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Service Worker download handshake timed out")), 3_000);
    port.onmessage = (event: MessageEvent<{ type?: string }>) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "SW_DOWNLOAD_READY") {
        clearTimeout(timer);
        resolve();
      } else if (msg.type === "ack") {
        const wake = ackResolve;
        ackResolve = null;
        if (wake) wake();
      } else if (msg.type === "cancel") {
        cancelled = true;
        const wake = ackResolve;
        ackResolve = null;
        if (wake) wake();
      }
    };
  });

  swController.postMessage(
    {
      type: "SW_DOWNLOAD_REGISTER",
      id,
      filename: options.filename,
      mimeType,
      totalBytes: options.totalBytes ?? null,
    },
    [channel.port2]
  );

  await readyPromise;

  const downloadUrl = `/sw-download/${encodeURIComponent(id)}`;
  if (options.triggerNavigation) {
    options.triggerNavigation(downloadUrl);
  } else if (typeof document !== "undefined") {
    const iframe = document.createElement("iframe");
    iframe.style.display = "none";
    iframe.src = downloadUrl;
    document.body.appendChild(iframe);
    window.setTimeout(() => iframe.remove(), 60_000);
  }

  const SW_ACK_TIMEOUT_MS = 15_000;
  const writeChunk = async (chunk: Uint8Array): Promise<void> => {
    if (closed || cancelled || !chunk.byteLength) return;
    const copy = chunk.slice();
    const len = copy.byteLength;
    const ackWait = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (ackResolve === onAck) ackResolve = null;
        closed = true;
        try {
          port.postMessage({ type: "abort", reason: "Service Worker ack timed out" });
          port.onmessage = null;
          port.close();
        } catch {
          // ignore
        }
        reject(new Error("Service Worker download stream ack timed out"));
      }, SW_ACK_TIMEOUT_MS);
      const onAck = () => {
        clearTimeout(timer);
        resolve();
      };
      ackResolve = onAck;
    });
    port.postMessage({ type: "chunk", data: copy.buffer }, [copy.buffer]);
    bytesWritten += len;
    await ackWait;
  };

  return {
    tier: "sw-stream",
    filename: options.filename,
    mimeType,
    supportsRandomAccess: false,
    get bytesWritten() {
      return bytesWritten;
    },
    write: writeChunk,
    async writeAt(_offset, chunk) {
      // Write-only stream: append sequentially
      await writeChunk(chunk);
    },
    async finalize() {
      if (!closed) {
        closed = true;
        try {
          port.postMessage({ type: "end" });
          port.onmessage = null;
          port.close();
        } catch {
          // ignore
        }
      }
      return {
        tier: "sw-stream",
        filename: options.filename,
        bytes: bytesWritten,
        savedToDisk: true,
        blob: null,
        cleanup: async () => undefined,
      };
    },
    async abort() {
      if (closed) return;
      closed = true;
      try {
        port.postMessage({ type: "abort", reason: "Download cancelled" });
        port.onmessage = null;
        port.close();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Fallback: In-memory random-access sink for Chrome 64+ WebView without OPFS/SW
 * and for deterministic Node unit tests.
 */
export function createMemorySink(filename: string, mimeType = "video/mp4"): DiskSink {
  const writes: Array<{ offset: number; data: Uint8Array }> = [];
  let cursor = 0;
  let maxLen = 0;
  let closed = false;

  const assemble = (): Uint8Array => {
    const out = new Uint8Array(maxLen);
    for (const entry of writes) {
      out.set(entry.data, entry.offset);
    }
    return out;
  };

  return {
    tier: "memory",
    filename,
    mimeType,
    supportsRandomAccess: true,
    get bytesWritten() {
      return maxLen;
    },
    async write(chunk) {
      if (closed || !chunk.byteLength) return;
      const copy = chunk.slice();
      writes.push({ offset: cursor, data: copy });
      cursor += copy.byteLength;
      if (cursor > maxLen) maxLen = cursor;
    },
    async writeAt(offset, chunk) {
      if (closed || !chunk.byteLength) return;
      const copy = chunk.slice();
      writes.push({ offset, data: copy });
      const end = offset + copy.byteLength;
      if (end > maxLen) maxLen = end;
      if (end > cursor) cursor = end;
    },
    async readAt(offset, length) {
      if (length <= 0) return new Uint8Array(0);
      const full = assemble();
      return full.subarray(offset, Math.min(full.length, offset + length));
    },
    async finalize() {
      closed = true;
      const assembled = assemble();
      writes.length = 0;
      const blob = new Blob([assembled as unknown as BlobPart], { type: mimeType });
      return {
        tier: "memory",
        filename,
        bytes: assembled.byteLength,
        savedToDisk: false,
        blob,
        cleanup: async () => undefined,
      };
    },
    async abort() {
      closed = true;
      writes.length = 0;
      maxLen = 0;
    },
  };
}

/**
 * Automatically create the best available DiskSink in priority order:
 * Tier 1 (FSA, when a pre-approved handle is supplied) ->
 * Tier 2 (OPFS) ->
 * Tier 3 (Service Worker ReadableStream, when sequential is acceptable) ->
 * Fallback (Memory).
 */
export async function createBestDiskSink(options: {
  filename: string;
  mimeType?: string;
  fsaHandle?: FileSystemFileHandleLike | null;
  opfsKey?: string;
  keepExistingData?: boolean;
  requireRandomAccess?: boolean;
  totalBytes?: number | null;
}): Promise<DiskSink> {
  const mimeType = options.mimeType ?? "video/mp4";

  if (options.fsaHandle) {
    try {
      return await createFsaSink(
        options.fsaHandle,
        options.filename,
        mimeType,
        options.keepExistingData === true
      );
    } catch {
      // Fall through to Tier 2 OPFS
    }
  }

  if (supportsOpfs()) {
    try {
      return await createOpfsSink({
        filename: options.filename,
        mimeType,
        opfsKey: options.opfsKey,
        keepExistingData: options.keepExistingData,
      });
    } catch {
      // Fall through to Tier 3 / memory
    }
  }

  if (!options.requireRandomAccess && supportsSwDownloadStream()) {
    try {
      return await createSwStreamSink({
        filename: options.filename,
        mimeType,
        totalBytes: options.totalBytes,
      });
    } catch {
      // Fall through to memory
    }
  }

  return createMemorySink(options.filename, mimeType);
}

const STREAM_COPY_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Stream a disk-backed `File` / `Blob` into an external `DiskSink` (e.g. Tier 1 FSA)
 * in <= 2 MB chunks via `blob.stream().getReader()` (with `blob.slice()` fallback),
 * keeping peak JS heap flat <= 30 MB.
 */
export async function streamBlobToDiskSink(blob: Blob, sink: DiskSink): Promise<void> {
  if (typeof blob.stream === "function") {
    const reader = blob.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          if (value.byteLength <= STREAM_COPY_CHUNK_BYTES) {
            await sink.write(value);
          } else {
            for (let off = 0; off < value.byteLength; off += STREAM_COPY_CHUNK_BYTES) {
              const end = Math.min(value.byteLength, off + STREAM_COPY_CHUNK_BYTES);
              await sink.write(value.subarray(off, end));
            }
          }
        }
      }
      return;
    } finally {
      reader.releaseLock();
    }
  }

  for (let off = 0; off < blob.size; off += STREAM_COPY_CHUNK_BYTES) {
    const end = Math.min(blob.size, off + STREAM_COPY_CHUNK_BYTES);
    const buf = await blob.slice(off, end).arrayBuffer();
    if (buf.byteLength > 0) {
      await sink.write(new Uint8Array(buf));
    }
  }
}

/**
 * Disk-backed cache for individual HLS segments so a post-reload checkpoint
 * resume can replay already-downloaded segments into a fresh remux worker /
 * StreamingMp4Builder without re-fetching them from the network or holding
 * the full episode in RAM.
 */
export interface HlsSegmentCache {
  readonly cacheKey: string;
  /** Persist a downloaded segment's bytes on disk. Returns true if persisted. */
  put(index: number, data: ArrayBuffer): Promise<boolean>;
  /** Check whether segment `index` is present on disk and return its byte size (0 if missing). */
  sizeOf(index: number): Promise<number>;
  /** Load a previously persisted segment from disk, or null if missing/evicted. */
  get(index: number): Promise<ArrayBuffer | null>;
  /** Remove all cached segment files for this download. */
  clear(totalUnits: number): Promise<void>;
}

function sanitizeCacheKey(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned || "hls";
}

function segmentCacheFilename(prefix: string, index: number): string {
  return `zenkai-hls-${prefix}-s${index}.seg`;
}

/**
 * OPFS-backed HLS segment cache. Each segment is stored in its own OPFS file
 * (`zenkai-hls-<key>-s<index>.seg`) so concurrent downloads never contend and
 * post-reload resume can stream segments one by one with flat RAM usage.
 */
export function createOpfsSegmentCache(
  cacheKey: string,
  dirOverride?: FileSystemDirectoryHandleLike
): HlsSegmentCache {
  const safeKey = sanitizeCacheKey(cacheKey);
  let dirPromise: Promise<FileSystemDirectoryHandleLike | null> | null = null;
  const getDir = (): Promise<FileSystemDirectoryHandleLike | null> => {
    if (dirOverride) return Promise.resolve(dirOverride);
    if (!supportsOpfs()) return Promise.resolve(null);
    dirPromise ??= (navigator.storage as StorageWithOpfs)
      .getDirectory!()
      .catch(() => null);
    return dirPromise;
  };

  return {
    cacheKey: safeKey,
    async put(index, data) {
      if (!data.byteLength) return false;
      try {
        const dir = await getDir();
        if (!dir) return false;
        const name = segmentCacheFilename(safeKey, index);
        const handle = await dir.getFileHandle(name, { create: true });
        const writable = await handle.createWritable({ keepExistingData: false });
        try {
          await writable.write(asArrayBufferView(new Uint8Array(data)));
          await writable.close();
          return true;
        } catch {
          await writable.abort?.().catch(() => undefined);
          return false;
        }
      } catch {
        return false;
      }
    },
    async sizeOf(index) {
      try {
        const dir = await getDir();
        if (!dir) return 0;
        const handle = await dir.getFileHandle(segmentCacheFilename(safeKey, index), {
          create: false,
        });
        const file = await handle.getFile();
        return file.size > 0 ? file.size : 0;
      } catch {
        return 0;
      }
    },
    async get(index) {
      try {
        const dir = await getDir();
        if (!dir) return null;
        const handle = await dir.getFileHandle(segmentCacheFilename(safeKey, index), {
          create: false,
        });
        const file = await handle.getFile();
        const buf = await file.arrayBuffer();
        return buf.byteLength > 0 ? buf : null;
      } catch {
        return null;
      }
    },
    async clear(totalUnits) {
      try {
        const dir = await getDir();
        if (!dir) return;
        const tasks: Promise<void>[] = [];
        for (let i = 0; i < totalUnits; i += 1) {
          tasks.push(
            dir.removeEntry(segmentCacheFilename(safeKey, i)).catch(() => undefined)
          );
        }
        await Promise.all(tasks);
      } catch {
        // ignore cleanup errors
      }
    },
  };
}

/** In-memory HLS segment cache for deterministic unit tests and benchmarks. */
export function createMemorySegmentCache(cacheKey = "mem-hls"): HlsSegmentCache {
  const store = new Map<number, Uint8Array>();
  return {
    cacheKey,
    async put(index, data) {
      if (!data.byteLength) return false;
      store.set(index, new Uint8Array(data).slice());
      return true;
    },
    async sizeOf(index) {
      return store.get(index)?.byteLength ?? 0;
    },
    async get(index) {
      const entry = store.get(index);
      if (!entry || !entry.byteLength) return null;
      return entry.slice().buffer;
    },
    async clear() {
      store.clear();
    },
  };
}
