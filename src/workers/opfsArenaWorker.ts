// ─────────────────────────────────────────────────────────────
//  L2 Off-Main-Thread OPFS SyncAccessHandle Arena Worker
//
//  Provides synchronous, low-overhead OPFS file I/O inside a Dedicated Worker
//  via `FileSystemFileHandle.createSyncAccessHandle()` (Chrome 102+, Safari
//  15.2+, Firefox 111+). On browsers without `createSyncAccessHandle`, `probe`
//  returns `{ ok: true, supported: false }` so the main thread falls back
//  transparently to async OPFS -> IndexedDB -> L1 RAM ring.
// ─────────────────────────────────────────────────────────────

const OPFS_DIR_NAME = "zenkai-binge-precache";
const OPFS_MANIFEST_FILE = "__manifest.json";
const OPFS_MANIFEST_TMP_FILE = "__manifest.json.tmp";
const OPFS_MANIFEST_BAK_FILE = "__manifest.json.bak";

interface SyncAccessHandleLike {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

interface WorkerFileHandleLike {
  createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
  move?: (newName: string) => Promise<void>;
}

interface WorkerDirHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<WorkerDirHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<WorkerFileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  keys?: () => AsyncIterable<string>;
}

type ArenaRequest =
  | { id: number; op: "probe" }
  | { id: number; op: "read"; key: string }
  | { id: number; op: "write"; key: string; data: ArrayBuffer }
  | { id: number; op: "delete"; key: string }
  | { id: number; op: "clear" }
  | { id: number; op: "readMetadata" }
  | { id: number; op: "writeMetadata"; json: string };

let dirPromise: Promise<WorkerDirHandleLike | null> | null = null;
let orphanGcRan = false;
const trackedKeys = new Set<string>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function getArenaDir(): Promise<WorkerDirHandleLike | null> {
  if (!dirPromise) {
    dirPromise = (async () => {
      try {
        const storage = (self as unknown as { navigator?: { storage?: { getDirectory?: () => Promise<WorkerDirHandleLike> } } })
          .navigator?.storage;
        if (!storage || typeof storage.getDirectory !== "function") return null;
        const root = await storage.getDirectory();
        if (!root || typeof root.getDirectoryHandle !== "function") return null;
        return await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
      } catch {
        return null;
      }
    })();
  }
  return dirPromise;
}

async function probeSyncAccess(): Promise<boolean> {
  const dir = await getArenaDir();
  if (!dir) return false;
  const probeKey = "__sync_probe__.tmp";
  try {
    const handle = await dir.getFileHandle(probeKey, { create: true });
    if (typeof handle.createSyncAccessHandle !== "function") {
      try {
        await dir.removeEntry(probeKey);
      } catch {
        /* ignore */
      }
      return false;
    }
    const sync = await handle.createSyncAccessHandle();
    try {
      const sample = new Uint8Array([0x5a, 0x4b]);
      sync.truncate(0);
      sync.write(sample, { at: 0 });
      sync.flush();
    } finally {
      sync.close();
    }
    try {
      await dir.removeEntry(probeKey);
    } catch {
      /* ignore */
    }
    return true;
  } catch {
    return false;
  }
}

async function readSyncBytes(key: string): Promise<ArrayBuffer | null> {
  const dir = await getArenaDir();
  if (!dir) return null;
  try {
    const handle = await dir.getFileHandle(key);
    if (typeof handle.createSyncAccessHandle !== "function") return null;
    const sync = await handle.createSyncAccessHandle();
    try {
      const size = sync.getSize();
      if (size <= 0) return new ArrayBuffer(0);
      const out = new Uint8Array(size);
      sync.read(out, { at: 0 });
      return out.buffer;
    } finally {
      sync.close();
    }
  } catch {
    return null;
  }
}

async function writeSyncBytes(key: string, data: Uint8Array): Promise<boolean> {
  const dir = await getArenaDir();
  if (!dir) return false;
  try {
    const handle = await dir.getFileHandle(key, { create: true });
    if (typeof handle.createSyncAccessHandle !== "function") return false;
    const sync = await handle.createSyncAccessHandle();
    try {
      sync.truncate(0);
      if (data.byteLength > 0) {
        sync.write(data, { at: 0 });
      }
      sync.flush();
    } finally {
      sync.close();
    }
    if (key !== OPFS_MANIFEST_FILE) trackedKeys.add(key);
    return true;
  } catch {
    return false;
  }
}

async function deleteSyncKey(key: string): Promise<void> {
  trackedKeys.delete(key);
  const dir = await getArenaDir();
  if (!dir) return;
  try {
    await dir.removeEntry(key);
  } catch {
    /* ignore missing */
  }
}

async function writeAtomicManifest(json: string): Promise<boolean> {
  const dir = await getArenaDir();
  if (!dir) return false;
  const bytes = encoder.encode(json);
  try {
    // 1. Write complete manifest to temp file and flush.
    const tmpHandle = await dir.getFileHandle(OPFS_MANIFEST_TMP_FILE, { create: true });
    if (typeof tmpHandle.createSyncAccessHandle !== "function") return false;
    const sync = await tmpHandle.createSyncAccessHandle();
    try {
      sync.truncate(0);
      if (bytes.byteLength > 0) {
        sync.write(bytes, { at: 0 });
      }
      sync.flush();
    } finally {
      sync.close();
    }

    // 2. Atomically rename temp -> __manifest.json when FileSystemFileHandle.move is available.
    if (typeof tmpHandle.move === "function") {
      try {
        await tmpHandle.move(OPFS_MANIFEST_FILE);
        return true;
      } catch {
        // Fall through to backup + write swap
      }
    }

    // 3. Fallback swap: keep a backup copy, write primary, then remove temp.
    await writeSyncBytes(OPFS_MANIFEST_BAK_FILE, bytes);
    const wrotePrimary = await writeSyncBytes(OPFS_MANIFEST_FILE, bytes);
    try {
      await dir.removeEntry(OPFS_MANIFEST_TMP_FILE);
    } catch {
      /* ignore */
    }
    return wrotePrimary;
  } catch {
    return false;
  }
}

async function readManifestSafe(): Promise<string | null> {
  for (const candidate of [OPFS_MANIFEST_FILE, OPFS_MANIFEST_BAK_FILE]) {
    const buf = await readSyncBytes(candidate);
    if (!buf || buf.byteLength === 0) continue;
    const text = decoder.decode(new Uint8Array(buf));
    try {
      JSON.parse(text);
      return text;
    } catch {
      // Corrupt/truncated manifest; try backup
    }
  }
  return null;
}

async function runStartupOrphanGc(manifestJson: string | null): Promise<void> {
  if (orphanGcRan) return;
  orphanGcRan = true;
  const dir = await getArenaDir();
  if (!dir || typeof dir.keys !== "function") return;

  const referenced = new Set<string>([OPFS_MANIFEST_FILE, OPFS_MANIFEST_BAK_FILE]);
  if (manifestJson) {
    try {
      const parsed = JSON.parse(manifestJson) as {
        entries?: Array<{ key?: string; opfsKey?: string }>;
        [k: string]: unknown;
      };
      if (Array.isArray(parsed?.entries)) {
        for (const item of parsed.entries) {
          if (typeof item?.key === "string") referenced.add(item.key);
          if (typeof item?.opfsKey === "string") referenced.add(item.opfsKey);
        }
      }
    } catch {
      // Ignore parse errors; still clean stale .tmp files below
    }
  }

  try {
    for await (const key of dir.keys()) {
      if (key === "__sync_probe__.tmp") continue;
      const isStaleTmp = key.endsWith(".tmp");
      const isOrphanSeg = key.endsWith(".seg") && referenced.size > 2 && !referenced.has(key);
      if (isStaleTmp || isOrphanSeg) {
        try {
          await dir.removeEntry(key);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

async function clearArena(): Promise<void> {
  const dir = await getArenaDir();
  if (!dir) return;
  const toRemove = new Set<string>(trackedKeys);
  toRemove.add(OPFS_MANIFEST_FILE);
  if (typeof dir.keys === "function") {
    try {
      for await (const key of dir.keys()) {
        toRemove.add(key);
      }
    } catch {
      /* fallback to trackedKeys */
    }
  }
  for (const key of toRemove) {
    try {
      await dir.removeEntry(key);
    } catch {
      /* ignore */
    }
  }
  trackedKeys.clear();
}

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<ArenaRequest>) => void) | null;
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
};

workerScope.onmessage = (event: MessageEvent<ArenaRequest>) => {
  const msg = event.data;
  if (!msg || typeof msg.id !== "number") return;

  void (async () => {
    try {
      switch (msg.op) {
        case "probe": {
          const supported = await probeSyncAccess();
          workerScope.postMessage({ id: msg.id, ok: true, supported });
          return;
        }
        case "read": {
          const buf = await readSyncBytes(msg.key);
          if (buf) {
            workerScope.postMessage({ id: msg.id, ok: true, data: buf }, [buf]);
          } else {
            workerScope.postMessage({ id: msg.id, ok: true, data: null });
          }
          return;
        }
        case "write": {
          const wrote = await writeSyncBytes(msg.key, new Uint8Array(msg.data));
          workerScope.postMessage({ id: msg.id, ok: true, wrote });
          return;
        }
        case "delete": {
          await deleteSyncKey(msg.key);
          workerScope.postMessage({ id: msg.id, ok: true });
          return;
        }
        case "clear": {
          await clearArena();
          workerScope.postMessage({ id: msg.id, ok: true });
          return;
        }
        case "readMetadata": {
          const json = await readManifestSafe();
          void runStartupOrphanGc(json);
          workerScope.postMessage({ id: msg.id, ok: true, json });
          return;
        }
        case "writeMetadata": {
          await writeAtomicManifest(msg.json);
          workerScope.postMessage({ id: msg.id, ok: true });
          return;
        }
      }
    } catch (error) {
      workerScope.postMessage({
        id: msg.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
};
