// ─────────────────────────────────────────────────────────────
//  Shared Zero-Copy Media Relay Fast-Path Utilities
//
//  Runtime-agnostic (zero Node imports) so both Vercel Node (`api/media.ts`)
//  and Cloudflare Pages (`functions/api/media.ts`) share:
//    1. Streaming `TransformStream` `.m3u8` playlist rewriter
//    2. Zero-copy `Uint8Array.subarray()` MPEG-TS `0x47` sync-byte stripper
//    3. Full 128-bit IPv6 + IPv4 CGNAT (`100.64.0.0/10`) SSRF validator
//    4. Clean CGNAT / IPv6 client quota key normalizer
// ─────────────────────────────────────────────────────────────

// ── 1. Zero-Copy MPEG-TS Sync-Byte Strip ─────────────────────

/**
 * Scans the leading prefix of a binary chunk for 3 consecutive MPEG-TS sync
 * packets (`0x47` every 188 bytes). Returns the byte offset of the first sync
 * packet (`0` if already aligned, `> 0` if preceded by fake PNG/JPG junk, or
 * `-1` if no MPEG-TS sync pattern is present).
 */
export function findTsSyncOffset(bytes: Uint8Array, maxScan = 1024): number {
  if (bytes.byteLength >= 376 && bytes[0] === 0x47 && bytes[188] === 0x47) {
    return 0;
  }
  const scanLimit = Math.min(maxScan, bytes.byteLength - 377);
  for (let offset = 1; offset <= scanLimit; offset += 1) {
    if (
      bytes[offset] === 0x47 &&
      bytes[offset + 188] === 0x47 &&
      bytes[offset + 376] === 0x47
    ) {
      return offset;
    }
  }
  return -1;
}

/**
 * Strips leading non-`0x47` junk bytes before an MPEG-TS packet sequence using
 * a zero-copy `Uint8Array.subarray()` view (no buffer allocation or memcpy).
 * Returns the original `bytes` unchanged if already aligned or not MPEG-TS.
 */
export function stripTsJunkPrefixZeroCopy(bytes: Uint8Array): Uint8Array {
  const offset = findTsSyncOffset(bytes);
  if (offset <= 0) return bytes;
  return bytes.subarray(offset);
}

// ── 2. Streaming TransformStream Playlist Rewriter ───────────

interface PlaylistRewriterState {
  expectStreamInfUri: boolean;
}

function relayUriFor(
  raw: string,
  base: URL,
  options: { forcePlaylist?: boolean; allowExtension?: boolean } = {}
): string {
  const resolved = new URL(raw, base);
  const isPlaylist =
    Boolean(options.forcePlaylist) ||
    (options.allowExtension !== false && /\.m3u8?$/i.test(resolved.pathname));
  const prefix = isPlaylist ? "/api/media?pl=1&u=" : "/api/media?u=";
  return `${prefix}${encodeURIComponent(resolved.toString())}`;
}

function rewritePlaylistLine(line: string, base: URL, state: PlaylistRewriterState): string {
  const trimmed = line.trim();
  if (!trimmed) return line;
  if (trimmed.startsWith("#")) {
    if (/^#EXT-X-STREAM-INF(?::|$)/i.test(trimmed)) {
      state.expectStreamInfUri = true;
    }
    const isPlaylistTag = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF)(?::|$)/i.test(trimmed);
    const isAssetOnlyTag = /^#EXT-X-(?:KEY|MAP)(?::|$)/i.test(trimmed);
    return line.replace(/URI="([^"]+)"/g, (_match, uri: string) =>
      `URI="${relayUriFor(uri, base, { forcePlaylist: isPlaylistTag, allowExtension: !isAssetOnlyTag })}"`
    );
  }
  const isStreamVariant = state.expectStreamInfUri;
  state.expectStreamInfUri = false;
  return relayUriFor(trimmed, base, { forcePlaylist: isStreamVariant });
}

/** Synchronous playlist text rewriter sharing the exact same line logic. */
export function rewritePlaylistText(text: string, base: URL): string {
  const state: PlaylistRewriterState = { expectStreamInfUri: false };
  return text
    .split(/\r?\n/)
    .map((line) => rewritePlaylistLine(line, base, state))
    .join("\n");
}

/**
 * Incremental streaming `TransformStream` that rewrites `.m3u8` lines as bytes
 * arrive from upstream without buffering the entire playlist before flushing
 * the first byte to the client.
 */
export function createPlaylistRewriteTransformStream(
  base: URL
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const encoder = new TextEncoder();
  const state: PlaylistRewriterState = { expectStreamInfUri: false };
  let carry = "";
  let emittedAnyLine = false;

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (!chunk || chunk.byteLength === 0) return;
      const decoded = carry + decoder.decode(chunk, { stream: true });
      const lines = decoded.split(/\r?\n/);
      // Retain the last element as incomplete line carry until next chunk or flush.
      carry = lines.pop() ?? "";
      if (lines.length === 0) return;

      let out = "";
      for (let i = 0; i < lines.length; i += 1) {
        const rewritten = rewritePlaylistLine(lines[i], base, state);
        if (emittedAnyLine) {
          out += "\n" + rewritten;
        } else {
          out += rewritten;
          emittedAnyLine = true;
        }
      }
      if (out.length > 0) {
        controller.enqueue(encoder.encode(out));
      }
    },
    flush(controller) {
      const tail = carry + decoder.decode();
      carry = "";
      if (tail.length === 0 && emittedAnyLine) {
        // Preserve trailing newline if the input ended with a line break.
        controller.enqueue(encoder.encode("\n"));
        return;
      }
      if (tail.length > 0 || !emittedAnyLine) {
        const rewritten = rewritePlaylistLine(tail, base, state);
        const out = emittedAnyLine ? "\n" + rewritten : rewritten;
        if (out.length > 0) {
          controller.enqueue(encoder.encode(out));
        }
      }
    },
  });
}

// ── 3. Full 128-bit IPv6 + IPv4 CGNAT SSRF Validator ─────────

function parseIpv4Octets(bare: string): [number, number, number, number] | null {
  const match = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return null;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

export function isPrivateIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  return (
    a === 0 || // 0.0.0.0/8 (this network)
    a === 10 || // 10.0.0.0/8 (RFC 1918)
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT RFC 6598)
    a === 127 || // 127.0.0.0/8 (loopback)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (RFC 1918)
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 (IETF protocol)
    (a === 192 && b === 168) || // 192.168.0.0/16 (RFC 1918)
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (benchmarking)
    a >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  );
}

/**
 * Parses an IPv6 literal (with optional `::` compression and optional trailing
 * dotted-quad IPv4) into its exact 16-byte (128-bit) representation.
 * Returns `null` if malformed.
 */
export function parseIpv6ToBytes(raw: string): Uint8Array | null {
  const bare = raw.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (!bare.includes(":")) return null;

  let ipv4Tail: [number, number, number, number] | null = null;
  let working = bare;
  const lastColon = bare.lastIndexOf(":");
  const tail = bare.slice(lastColon + 1);
  if (tail.includes(".")) {
    ipv4Tail = parseIpv4Octets(tail);
    if (!ipv4Tail) return null;
    working = bare.slice(0, lastColon);
    if (working.endsWith(":")) {
      // e.g. `::ffff:127.0.0.1` -> `::ffff` or `::127.0.0.1` -> `:`
      if (working === ":") working = "::";
    }
  }

  const targetHextets = ipv4Tail ? 6 : 8;
  const doubleColonIdx = working.indexOf("::");
  let hextets: number[];

  if (doubleColonIdx !== -1) {
    // Only one `::` is valid in IPv6
    if (working.indexOf("::", doubleColonIdx + 2) !== -1) return null;
    const leftRaw = working.slice(0, doubleColonIdx);
    const rightRaw = working.slice(doubleColonIdx + 2);
    const leftParts = leftRaw ? leftRaw.split(":") : [];
    const rightParts = rightRaw ? rightRaw.split(":") : [];
    const missing = targetHextets - (leftParts.length + rightParts.length);
    if (missing < 0) return null;
    hextets = [];
    for (const part of leftParts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      hextets.push(parseInt(part, 16));
    }
    for (let i = 0; i < missing; i += 1) hextets.push(0);
    for (const part of rightParts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      hextets.push(parseInt(part, 16));
    }
  } else {
    const parts = working.split(":");
    if (parts.length !== targetHextets) return null;
    hextets = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      hextets.push(parseInt(part, 16));
    }
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < hextets.length; i += 1) {
    bytes[i * 2] = (hextets[i] >> 8) & 0xff;
    bytes[i * 2 + 1] = hextets[i] & 0xff;
  }
  if (ipv4Tail) {
    bytes[12] = ipv4Tail[0];
    bytes[13] = ipv4Tail[1];
    bytes[14] = ipv4Tail[2];
    bytes[15] = ipv4Tail[3];
  }
  return bytes;
}

function isAllZero(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

/**
 * Full 128-bit IPv6 + IPv4 SSRF validator.
 * Rejects loopback, RFC 1918, CGNAT (`100.64.0.0/10`), link-local, ULA
 * (`fc00::/7`), site-local (`fec0::/10`), multicast (`ff00::/8`), IPv4-mapped
 * (`::ffff:0:0/96`), IPv4-compatible (`::/96`), NAT64 (`64:ff9b::/96` &
 * `64:ff9b:1::/48`), 6to4 (`2002::/16` private inner IPv4), Teredo (`2001::/32`),
 * discard (`100::/64`), documentation (`2001:db8::/32`), and malformed literals.
 */
export function isPrivateIp128(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "").split("%")[0].trim().toLowerCase();
  if (!bare) return true;

  // IPv4 literal
  const ipv4 = parseIpv4Octets(bare);
  if (ipv4) {
    return isPrivateIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }

  // IPv6 literal (full 128-bit check)
  if (bare.includes(":")) {
    const b = parseIpv6ToBytes(bare);
    if (!b) return true; // malformed IPv6 -> block

    // ::/128 (unspecified) and ::1/128 (loopback)
    if (isAllZero(b, 0, 15) && (b[15] === 0 || b[15] === 1)) return true;

    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (isAllZero(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) {
      return isPrivateIpv4Octets(b[12], b[13], b[14], b[15]);
    }

    // ::ffff:0:0:0/96 (IPv4-translated SIIT)
    if (isAllZero(b, 0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) {
      return isPrivateIpv4Octets(b[12], b[13], b[14], b[15]);
    }

    // ::/96 (deprecated IPv4-compatible IPv6)
    if (isAllZero(b, 0, 12)) {
      return isPrivateIpv4Octets(b[12], b[13], b[14], b[15]);
    }

    // 64:ff9b::/96 (Well-known NAT64 prefix -> check embedded IPv4)
    if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && isAllZero(b, 4, 12)) {
      return isPrivateIpv4Octets(b[12], b[13], b[14], b[15]);
    }

    // 64:ff9b:1::/48 (Local-use NAT64)
    if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0x00 && b[5] === 0x01) {
      return true;
    }

    // 100::/64 (Discard-only prefix)
    if (b[0] === 0x01 && b[1] === 0x00 && isAllZero(b, 2, 8)) return true;

    // 2001::/32 (Teredo tunneling — can encapsulate private IPv4)
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true;

    // 2001:2::/48 (Benchmarking)
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x02 && b[4] === 0x00 && b[5] === 0x00) {
      return true;
    }

    // 2001:db8::/32 (Documentation)
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true;

    // 2002::/16 (6to4 -> embedded IPv4 in bytes 2..5)
    if (b[0] === 0x20 && b[1] === 0x02) {
      return isPrivateIpv4Octets(b[2], b[3], b[4], b[5]);
    }

    // fc00::/7 (Unique Local Address: fc00:: - fdff::)
    if ((b[0] & 0xfe) === 0xfc) return true;

    // fe80::/10 (Link-local unicast: fe80:: - febf::)
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true;

    // fec0::/10 (Deprecated site-local: fec0:: - feff::)
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true;

    // ff00::/8 (Multicast)
    if (b[0] === 0xff) return true;

    return false;
  }

  return false;
}

// ── 4. CGNAT & IPv6 Client Quota Key Normalization ───────────

export function isCgnatIpv4(address: string): boolean {
  const octets = parseIpv4Octets(address.trim());
  if (!octets) return false;
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

/**
 * Normalizes a client IP header value into a clean quota key:
 * - Unwraps IPv4-mapped IPv6 (`::ffff:x.y.z.w` -> `x.y.z.w`)
 * - Strips brackets/ports (`[2001:db8::1]:443`, `1.2.3.4:5678`)
 * - Normalizes CGNAT (`100.64.0.0/10`) to `cgnat:<a.b.c.d>`
 * - Normalizes IPv6 to its canonical `/64` prefix (`v6:<h0>:<h1>:<h2>:<h3>`)
 */
export function normalizeClientQuotaKey(rawIp: string | null | undefined): string {
  if (!rawIp) return "anonymous";
  let cleaned = rawIp.split(",")[0].trim();
  if (!cleaned) return "anonymous";

  // Strip bracketed IPv6 with optional port: `[2001:4860::1]:1234`
  if (cleaned.startsWith("[")) {
    const closeIdx = cleaned.indexOf("]");
    if (closeIdx > 1) {
      cleaned = cleaned.slice(1, closeIdx);
    }
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(cleaned)) {
    // Strip IPv4:port
    cleaned = cleaned.slice(0, cleaned.lastIndexOf(":"));
  }

  cleaned = cleaned.split("%")[0].toLowerCase();

  // Direct IPv4
  const ipv4 = parseIpv4Octets(cleaned);
  if (ipv4) {
    const canonical = `${ipv4[0]}.${ipv4[1]}.${ipv4[2]}.${ipv4[3]}`;
    if (ipv4[0] === 100 && ipv4[1] >= 64 && ipv4[1] <= 127) {
      return `cgnat:${canonical}`;
    }
    return canonical;
  }

  // IPv6
  if (cleaned.includes(":")) {
    const bytes = parseIpv6ToBytes(cleaned);
    if (bytes) {
      // Unwrap IPv4-mapped IPv6 (::ffff:0:0/96)
      if (isAllZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
        const mapped = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
        if (bytes[12] === 100 && bytes[13] >= 64 && bytes[13] <= 127) {
          return `cgnat:${mapped}`;
        }
        return mapped;
      }
      const h0 = ((bytes[0] << 8) | bytes[1]).toString(16);
      const h1 = ((bytes[2] << 8) | bytes[3]).toString(16);
      const h2 = ((bytes[4] << 8) | bytes[5]).toString(16);
      const h3 = ((bytes[6] << 8) | bytes[7]).toString(16);
      return `v6:${h0}:${h1}:${h2}:${h3}`;
    }
  }

  return cleaned || "anonymous";
}
