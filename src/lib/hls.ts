// ─────────────────────────────────────────────────────────────
//  Just enough HLS to save a file: master → variant → segments.
//
//  Segments are concatenated in order, which is what an HLS player does.
//  MPEG-TS segments concatenate into a playable .ts; fMP4 playlists keep
//  their init segment at the front, so the result is a playable .m4s.
// ─────────────────────────────────────────────────────────────

export interface Variant {
  url: string;
  bandwidth: number;
  height: number | null;
}

export interface SegmentKey {
  method: string;
  uri: string;
  iv: Uint8Array<ArrayBuffer> | null;
}

/** A sub-range of the file named by a segment's URL (`EXT-X-BYTERANGE`). */
export interface ByteRange {
  length: number;
  /** absolute byte offset in the file, already resolved */
  offset: number;
}

export interface Segment {
  url: string;
  key: SegmentKey | null;
  /** EXTINF duration in seconds (0 when the playlist doesn't say) */
  duration: number;
  /** position of this segment in the episode, in seconds */
  start: number;
  /**
   * The segment's own media-sequence number. This is what an `AES-128` key
   * with no explicit `IV=` uses as its initialisation vector, so it has to be
   * the number the playlist gave it — *not* its index in whatever slice of
   * the playlist is being downloaded. A clip that starts at segment 40 needs
   * IV 40 for its first segment, not IV 0.
   */
  sequence: number;
  /** a sub-range of `url`, when the playlist addresses one file in pieces */
  range: ByteRange | null;
  /** a timestamp discontinuity starts at this segment (splice, ad break) */
  discontinuity: boolean;
}

export interface MediaPlaylist {
  segments: Segment[];
  /** fMP4 initialisation segment, if the playlist declares one */
  init: string | null;
  encrypted: boolean;
  /** EXT-X-MEDIA-SEQUENCE: the sequence number of the first segment */
  mediaSequence: number;
  /** how many discontinuities this playlist spans */
  discontinuities: number;
}

const absolute = (value: string, base: string): string => {
  try {
    return new URL(value, base).toString();
  } catch {
    return value;
  }
};

const attributes = (line: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const body = line.slice(line.indexOf(":") + 1);
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body))) {
    out[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return out;
};

export const isMaster = (text: string): boolean => /#EXT-X-STREAM-INF/.test(text);

/** Every rendition the master offers, best first. */
export function parseMaster(text: string, baseUrl: string): Variant[] {
  const lines = text.split(/\r?\n/);
  const variants: Variant[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    const attrs = attributes(lines[i]);
    const uri = lines.slice(i + 1).find((line) => line.trim() && !line.startsWith("#"));
    if (!uri) continue;
    const resolution = attrs.RESOLUTION?.match(/^\d+x(\d+)$/);
    variants.push({
      url: absolute(uri.trim(), baseUrl),
      bandwidth: Number(attrs.BANDWIDTH ?? 0) || 0,
      height: resolution ? Number(resolution[1]) : null,
    });
  }
  return variants.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || b.bandwidth - a.bandwidth);
}

/** The best rendition to save; `maxHeight` caps the file size on phones. */
export function pickVariant(variants: Variant[], maxHeight = 1080): Variant | null {
  if (!variants.length) return null;
  const within = variants.filter((variant) => (variant.height ?? 0) <= maxHeight);
  // Nothing under the cap: the smallest rendition is still kinder than the best.
  return within[0] ?? variants[variants.length - 1];
}

/** The rendition at a chosen height, or the best one under it. */
export function variantAtHeight(variants: Variant[], height: number): Variant | null {
  const exact = variants.find((variant) => variant.height === height);
  return exact ?? pickVariant(variants, height);
}

const parseIv = (value: string | undefined): Uint8Array<ArrayBuffer> | null => {
  if (!value) return null;
  const hex = value.replace(/^0x/i, "");
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/** The IV an `AES-128` segment without an explicit `IV=` attribute uses. */
export function sequenceIv(sequence: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(16);
  let value = Math.max(0, Math.floor(sequence));
  for (let i = 15; i >= 0 && value > 0; i -= 1) {
    iv[i] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return iv;
}

export function parseMedia(text: string, baseUrl: string): MediaPlaylist {
  const lines = text.split(/\r?\n/);
  const segments: Segment[] = [];
  let key: SegmentKey | null = null;
  let init: string | null = null;
  let encrypted = false;
  let pending = 0;
  let cursor = 0;
  let mediaSequence = 0;
  let discontinuity = false;
  let discontinuities = 0;
  /** `EXT-X-BYTERANGE` applies to the next segment only. */
  let byterange: { length: number; offset: number | null } | null = null;
  /** Where the previous sub-range ended, for a byte range that omits its offset. */
  let previousEnd: { url: string; at: number } | null = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      mediaSequence = Number(line.slice(22).trim()) || 0;
      continue;
    }

    if (line.startsWith("#EXT-X-DISCONTINUITY") && !line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE")) {
      discontinuity = true;
      discontinuities += 1;
      continue;
    }

    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      const [length, offset] = line.slice(17).split("@");
      const size = Number(length);
      if (Number.isFinite(size) && size > 0) {
        const at = offset === undefined || offset === "" ? null : Number(offset);
        byterange = { length: size, offset: Number.isFinite(at as number) ? (at as number) : null };
      }
      continue;
    }

    if (line.startsWith("#EXTINF:")) {
      pending = Number(line.slice(8).split(",")[0]) || 0;
      continue;
    }

    if (line.startsWith("#EXT-X-KEY")) {
      const attrs = attributes(line);
      const method = (attrs.METHOD ?? "NONE").toUpperCase();
      if (method === "NONE" || !attrs.URI) {
        key = null;
      } else {
        key = { method, uri: absolute(attrs.URI, baseUrl), iv: parseIv(attrs.IV) };
        encrypted = true;
      }
      continue;
    }

    if (line.startsWith("#EXT-X-MAP")) {
      const attrs = attributes(line);
      const uri = attrs.URI;
      if (uri) init = absolute(uri, baseUrl);
      continue;
    }

    if (line.startsWith("#")) continue;

    const url = absolute(line, baseUrl);
    let range: ByteRange | null = null;
    if (byterange) {
      // A range without an offset continues where the previous one stopped;
      // anything else would read the wrong bytes out of a shared file.
      const carried: number = previousEnd && previousEnd.url === url ? previousEnd.at : 0;
      const offset: number = byterange.offset ?? carried;
      range = { length: byterange.length, offset };
      previousEnd = { url, at: offset + byterange.length };
      byterange = null;
    }

    segments.push({
      url,
      key,
      duration: pending,
      start: cursor,
      sequence: mediaSequence + segments.length,
      range,
      discontinuity,
    });
    discontinuity = false;
    cursor += pending;
    pending = 0;
  }

  return { segments, init, encrypted, mediaSequence, discontinuities };
}

export interface SliceResult {
  segments: Segment[];
  /** where the kept segments start, so subtitles can be shifted to match */
  start: number;
  /** where they end */
  end: number;
  /** true when segments were left out at either end */
  cut: boolean;
  /**
   * True when the kept window contains a timestamp discontinuity — an ad break
   * or a splice. Cutting there would make the two sides disagree about time,
   * so the caller has to say so instead of shipping a file that drifts.
   */
  spliced: boolean;
}

/**
 * The segments covering `from`–`to`. Segments are the smallest unit, so a
 * clip starts at the beginning of the segment that contains `from` and ends
 * at the end of the one containing `to` — usually within a few seconds.
 */
export function sliceSegments(
  segments: Segment[],
  from = 0,
  to = Number.POSITIVE_INFINITY
): SliceResult {
  const start = Math.max(0, from);
  const end = Math.max(start, to);
  const kept = segments.filter((segment) => segment.start + segment.duration > start && segment.start < end);
  if (!kept.length) return { segments: [], start, end, cut: true, spliced: false };
  const firstStart = kept[0].start;
  const last = kept[kept.length - 1];
  // A discontinuity *inside* the window is a splice: the first segment of a
  // window is fine (every clip starts somewhere), the rest are not.
  const spliced = kept.slice(1).some((segment) => segment.discontinuity);
  return {
    segments: kept,
    start: firstStart,
    end: last.start + last.duration,
    cut: kept.length !== segments.length,
    spliced,
  };
}

/** Total duration in seconds, for a "how big is this" estimate. */
export function totalDuration(text: string): number {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("#EXTINF:"))
    .reduce((sum, line) => sum + (Number(line.slice(8).split(",")[0]) || 0), 0);
}
