// ─────────────────────────────────────────────────────────────
//  Lazy `.z4kw.bin` Micro-CNN Weight Loader & Validator (v1 + v2)
//
//  Fetches compact binary weight packs under `/weights/*.z4kw.bin`
//  ONLY when the HyperRes-2× GPU path activates. Supports both:
//   - `Z4KW` v1 (`1,284` / `1,372` params: balanced, hq, cam)
//   - `Z4KW` v2 (trained anime-degradation packs:
//       `lite-v2` 3,932 params, `frontier-v2` 21,940 params,
//       and strictly lazy desktop-only `desktop-v2` 85,348 params)
//  Validates magic `Z4KW`, version, parameter count, layer descriptors,
//  and IEEE CRC32 checksum, unpacks to Float32Array and IEEE-754
//  Uint16Array (fp16), and falls back cleanly to `null` if offline,
//  missing, or corrupt.
// ─────────────────────────────────────────────────────────────

export type HyperResWeightProfile =
  | "balanced"
  | "hq"
  | "cam"
  | "repvgg-8ch"
  | "repvgg-16ch"
  | "lite-v2"
  | "frontier-v2"
  | "desktop-v2";

export const Z4KW_MAGIC = 0x574b345a; // "Z4KW" little-endian
export const Z4KW_SUPPORTED_VERSION = 1;
export const Z4KW_VERSION_V2 = 2;
export const Z4KW_SUPPORTED_VERSIONS: readonly number[] = [1, 2];
export const Z4KW_QUANT_INT8 = 1;
export const Z4KW_QUANT_FP16 = 2;
export const Z4KW_EXPECTED_PARAMS = 1372;
export const Z4KW_LEGACY_PARAMS = 1284;
export const Z4KW_REPVGG_8CH_PARAMS = 1284;
export const Z4KW_REPVGG_16CH_PARAMS = 4868;
export const Z4KW_V2_LITE_PARAMS = 3932;
export const Z4KW_V2_FRONTIER_PARAMS = 21940;
export const Z4KW_V2_DESKTOP_PARAMS = 85348;
export const Z4KW_MAX_V2_PARAMS = 200_000;
export const Z4KW_HEADER_BYTES = 24;
export const Z4KW_LAYER_DESC_BYTES = 16;

export interface Z4kwLayerDescriptor {
  inChannels: number;
  outChannels: number;
  kernelSize: number;
  stride: number;
  scale: number;
  weightCount: number;
  offset: number;
}

export interface ParsedZ4kwWeights {
  version: number;
  quantFormat: number;
  paramCount: number;
  layerCount: number;
  checksum: number;
  profileId: number;
  layers: readonly Z4kwLayerDescriptor[];
  /** Unpacked float32 weights for WebGPU storage/uniform buffers or WebGL2. */
  float32: Float32Array;
  /** IEEE-754 binary16 packed weights for compact GPU upload. */
  float16: Uint16Array;
}

const WEIGHT_URLS: Readonly<Record<HyperResWeightProfile, string>> = {
  balanced: "/weights/hyperres-2x-balanced.z4kw.bin",
  hq: "/weights/hyperres-2x-hq.z4kw.bin",
  cam: "/weights/hyperres-2x-cam.z4kw.bin",
  "repvgg-8ch": "/weights/hyperres-repvgg-8ch.z4kw.bin",
  "repvgg-16ch": "/weights/hyperres-repvgg-16ch.z4kw.bin",
  "lite-v2": "/weights/hyperres-lite-v2.z4kw.bin",
  "frontier-v2": "/weights/hyperres-frontier-v2.z4kw.bin",
  "desktop-v2": "/weights/hyperres-desktop-v2.z4kw.bin",
};

const DESKTOP_DISCRETE_GPU_RE =
  /rtx|gtx|radeon rx|radeon pro|geforce|arc a\d|apple m[1-9]|nvidia|amd radeon/i;
const MOBILE_OR_SOFTWARE_GPU_RE =
  /adreno|mali|powervr|immortalis|xclipse|swiftshader|llvmpipe|softpipe|software|warp|basic render/i;

export interface DesktopWeightGateEnv {
  hasWebGPU: boolean;
  isMobile?: boolean;
  isAndroidWebView?: boolean;
  isSoftwareRenderer?: boolean;
  rendererName?: string;
}

/**
 * Returns true if the given weight profile is strictly desktop-only
 * and must NEVER be fetched on mobile, low-end, or Android WebView devices.
 */
export function isDesktopOnlyWeightProfile(profile: HyperResWeightProfile): boolean {
  return profile === "desktop-v2";
}

/**
 * Strict gate for the 85,348-param desktop-only Restore+2× CNN (`desktop-v2`).
 * Requires active WebGPU on a non-mobile, non-Android, non-software desktop GPU.
 */
export function canLoadDesktopWeights(env: DesktopWeightGateEnv): boolean {
  if (!env.hasWebGPU) return false;
  if (env.isMobile || env.isAndroidWebView || env.isSoftwareRenderer) return false;
  const renderer = (env.rendererName ?? "").trim();
  if (renderer && MOBILE_OR_SOFTWARE_GPU_RE.test(renderer)) return false;
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    if (/Android|iPhone|iPad|iPod|Mobile|wv\)/i.test(ua)) return false;
  }
  if (renderer) {
    return DESKTOP_DISCRETE_GPU_RE.test(renderer);
  }
  return true;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

/** Converts a JS number to IEEE-754 binary16 (uint16). */
export function float32ToFloat16Bits(val: number): number {
  if (Number.isNaN(val)) return 0x7e00;
  f32Scratch[0] = val;
  const x = u32Scratch[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;

  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x00800000) >>> (1 - exp);
    return sign | ((mant + 0x00001000) >>> 13);
  }
  if (exp >= 31) {
    return sign | 0x7c00;
  }
  const rounded = (exp << 10) + ((mant + 0x00001000) >>> 13);
  return sign | (rounded >= 0x7c00 ? 0x7c00 : rounded);
}

/** Converts IEEE-754 binary16 (uint16) back to float32. */
export function float16BitsToFloat32(bits: number): number {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) {
    return sign * Math.pow(2, -14) * (frac / 1024);
  }
  if (exp === 31) {
    return frac === 0 ? sign * Infinity : Number.NaN;
  }
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

/**
 * Validates and unpacks a `.z4kw.bin` v1 or v2 weight pack buffer.
 * Throws a descriptive `Error` if magic, version, param count, bounds, or CRC32 fails.
 */
export function parseZ4kwWeights(buffer: ArrayBuffer | Uint8Array): ParsedZ4kwWeights {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < Z4KW_HEADER_BYTES) {
    throw new Error(`Z4KW weight pack too small (${bytes.byteLength} bytes)`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== Z4KW_MAGIC) {
    throw new Error(`Invalid Z4KW magic: 0x${magic.toString(16)}`);
  }

  const version = view.getUint16(4, true);
  if (version !== Z4KW_SUPPORTED_VERSION && version !== Z4KW_VERSION_V2) {
    throw new Error(`Unsupported Z4KW version: ${version}`);
  }

  const quantFormat = view.getUint16(6, true);
  if (quantFormat !== Z4KW_QUANT_INT8 && quantFormat !== Z4KW_QUANT_FP16) {
    throw new Error(`Unsupported Z4KW quant format: ${quantFormat}`);
  }

  const paramCount = view.getUint32(8, true);
  const layerCount = view.getUint32(12, true);
  const expectedChecksum = view.getUint32(16, true);
  const profileId = view.getUint32(20, true);

  if (version === Z4KW_SUPPORTED_VERSION) {
    if (paramCount !== Z4KW_EXPECTED_PARAMS && paramCount !== Z4KW_LEGACY_PARAMS) {
      throw new Error(
        `Unexpected Z4KW param count: ${paramCount} (expected ${Z4KW_EXPECTED_PARAMS} or ${Z4KW_LEGACY_PARAMS})`
      );
    }
    if (layerCount === 0 || layerCount > 16) {
      throw new Error(`Invalid Z4KW layer count: ${layerCount}`);
    }
  } else {
    if (paramCount === 0 || paramCount > Z4KW_MAX_V2_PARAMS) {
      throw new Error(`Unexpected Z4KW v2 param count: ${paramCount}`);
    }
    if (layerCount === 0 || layerCount > 32) {
      throw new Error(`Invalid Z4KW v2 layer count: ${layerCount}`);
    }
  }

  const payload = bytes.subarray(Z4KW_HEADER_BYTES);
  const actualChecksum = computeCrc32(payload);
  if (actualChecksum !== expectedChecksum) {
    throw new Error(
      `Z4KW CRC32 mismatch: expected 0x${expectedChecksum.toString(16)}, got 0x${actualChecksum.toString(16)}`
    );
  }

  const descBytes = layerCount * Z4KW_LAYER_DESC_BYTES;
  const bytesPerWeight = quantFormat === Z4KW_QUANT_FP16 ? 2 : 1;
  const requiredLength = Z4KW_HEADER_BYTES + descBytes + paramCount * bytesPerWeight;
  if (bytes.byteLength < requiredLength) {
    throw new Error(`Truncated Z4KW payload (${bytes.byteLength} < ${requiredLength})`);
  }

  const layers: Z4kwLayerDescriptor[] = [];
  const float32 = new Float32Array(paramCount);
  const float16 = new Uint16Array(paramCount);

  let descOffset = Z4KW_HEADER_BYTES;
  let dataOffset = Z4KW_HEADER_BYTES + descBytes;
  let paramOffset = 0;

  for (let i = 0; i < layerCount; i += 1) {
    const inChannels = view.getUint16(descOffset + 0, true);
    const outChannels = view.getUint16(descOffset + 2, true);
    const kernelSize = view.getUint16(descOffset + 4, true);
    const stride = view.getUint16(descOffset + 6, true);
    const scale = view.getFloat32(descOffset + 8, true);
    const weightCount = view.getUint32(descOffset + 12, true);
    descOffset += Z4KW_LAYER_DESC_BYTES;

    if (paramOffset + weightCount > paramCount) {
      throw new Error(`Z4KW layer ${i} overflows paramCount`);
    }

    layers.push({
      inChannels,
      outChannels,
      kernelSize,
      stride,
      scale,
      weightCount,
      offset: paramOffset,
    });

    for (let j = 0; j < weightCount; j += 1) {
      let val: number;
      if (quantFormat === Z4KW_QUANT_INT8) {
        val = view.getInt8(dataOffset) * scale;
        dataOffset += 1;
        float32[paramOffset + j] = val;
        float16[paramOffset + j] = float32ToFloat16Bits(val);
      } else {
        const bits = view.getUint16(dataOffset, true);
        dataOffset += 2;
        val = float16BitsToFloat32(bits);
        float16[paramOffset + j] = bits;
        float32[paramOffset + j] = val;
      }
    }
    paramOffset += weightCount;
  }

  if (paramOffset !== paramCount) {
    throw new Error(`Z4KW layer sum mismatch (${paramOffset} !== ${paramCount})`);
  }

  return {
    version,
    quantFormat,
    paramCount,
    layerCount,
    checksum: actualChecksum,
    profileId,
    layers,
    float32,
    float16,
  };
}

export function getZ4kwWeightUrl(profile: HyperResWeightProfile): string {
  return WEIGHT_URLS[profile];
}

const weightCache = new Map<HyperResWeightProfile, ParsedZ4kwWeights>();
const inflightRequests = new Map<HyperResWeightProfile, Promise<ParsedZ4kwWeights | null>>();

export interface LoadZ4kwWeightsOptions {
  fetchFn?: typeof fetch;
  baseUrl?: string;
  /** Optional desktop gate context; desktop-only packs are blocked unless allowed. */
  desktopGate?: DesktopWeightGateEnv;
}

/**
 * Lazily fetches, validates, and caches a `.z4kw.bin` Micro-CNN weight pack.
 * Returns `null` on offline / network / validation failure or when a desktop-only
 * weight pack is blocked on mobile/low-end hardware.
 */
export async function loadHyperResWeights(
  profile: HyperResWeightProfile,
  options: LoadZ4kwWeightsOptions = {}
): Promise<ParsedZ4kwWeights | null> {
  if (isDesktopOnlyWeightProfile(profile) && options.desktopGate && !canLoadDesktopWeights(options.desktopGate)) {
    return null;
  }

  const cached = weightCache.get(profile);
  if (cached) return cached;

  const existing = inflightRequests.get(profile);
  if (existing) return existing;

  const fetchImpl = options.fetchFn ?? (typeof fetch === "function" ? fetch : null);
  if (!fetchImpl) return null;

  const relUrl = getZ4kwWeightUrl(profile);
  const url = options.baseUrl ? `${options.baseUrl.replace(/\/$/, "")}${relUrl}` : relUrl;

  const promise = (async (): Promise<ParsedZ4kwWeights | null> => {
    try {
      const response = await fetchImpl(url, { cache: "force-cache" });
      if (!response.ok) return null;
      const buf = await response.arrayBuffer();
      const parsed = parseZ4kwWeights(buf);
      weightCache.set(profile, parsed);
      return parsed;
    } catch {
      return null;
    } finally {
      inflightRequests.delete(profile);
    }
  })();

  inflightRequests.set(profile, promise);
  return promise;
}

export function getCachedHyperResWeights(
  profile: HyperResWeightProfile
): ParsedZ4kwWeights | null {
  return weightCache.get(profile) ?? null;
}

export function clearHyperResWeightCache(): void {
  weightCache.clear();
  inflightRequests.clear();
}
