// ─────────────────────────────────────────────────────────────
//  Fragmented MP4 → ordinary MP4.
//
//  mux.js writes a *fragmented* MP4: an init segment whose `mvhd` and
//  `mdhd` durations are "unknown" (0xFFFFFFFF) followed by `moof`/`mdat`
//  pairs. Browsers, VLC and mpv play it, but a phone's gallery asks the
//  container how long it is, gets "unknown", and refuses to open the file.
//
//  This rebuilds the same samples as a plain, indexed MP4: one `moov`
//  with real `stbl` tables (stts/ctts/stss/stsc/stsz/stco) and a single
//  `mdat`. Same elementary streams, no re-encode, no quality loss.
//
//  Anything it does not understand makes it return `null`, and the caller
//  keeps the fragmented file rather than failing the download.
// ─────────────────────────────────────────────────────────────

import type { DiskSink, DiskSinkResult } from "./diskSink.js";

const text = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

const u32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;

const i32 = (bytes: Uint8Array, at: number): number => {
  const value = u32(bytes, at);
  return value > 0x7fffffff ? value - 2 ** 32 : value;
};

const u64 = (bytes: Uint8Array, at: number): number => u32(bytes, at) * 2 ** 32 + u32(bytes, at + 4);

interface Box {
  type: string;
  /** first byte of the box's own data (after size/type/optional largesize) */
  body: number;
  /** where the box starts */
  start: number;
  end: number;
}

const boxes = (bytes: Uint8Array, from: number, to: number): Box[] => {
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = u32(bytes, at);
    const type = text(bytes, at + 4);
    let header = 8;
    if (size === 1) {
      size = u64(bytes, at + 8);
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header || at + size > to) break;
    out.push({ type, start: at, body: at + header, end: at + size });
    at += size;
  }
  return out;
};

const find = (list: Box[], type: string): Box | undefined => list.find((box) => box.type === type);
const child = (bytes: Uint8Array, box: Box, type: string): Box | undefined =>
  find(boxes(bytes, box.body, box.end), type);

const writeType = (out: Uint8Array, at: number, type: string): void => {
  out[at] = type.charCodeAt(0);
  out[at + 1] = type.charCodeAt(1);
  out[at + 2] = type.charCodeAt(2);
  out[at + 3] = type.charCodeAt(3);
};

const box = (type: string, ...parts: (Uint8Array | number[])[]): Uint8Array => {
  let bodyLength = 0;
  for (const part of parts) bodyLength += part.length;
  const out = new Uint8Array(8 + bodyLength);
  new DataView(out.buffer).setUint32(0, out.length);
  writeType(out, 4, type);
  let at = 8;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const allocFullBox = (
  type: string,
  version: number,
  flags: number,
  bodyLength: number
): { bytes: Uint8Array; view: DataView } => {
  const bytes = new Uint8Array(12 + bodyLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, bytes.length);
  writeType(bytes, 4, type);
  view.setUint32(8, ((version & 0xff) << 24) | (flags & 0xffffff));
  return { bytes, view };
};

const fullBox = (
  type: string,
  version: number,
  flags: number,
  ...parts: (Uint8Array | number[])[]
): Uint8Array => box(type, be32(version * 0x1000000 + flags), ...parts);

const be16 = (value: number): number[] => [(value >>> 8) & 0xff, value & 0xff];

const be32 = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];

const MATRIX = [
  0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000,
];

/** The movie header: duration is filled in once the samples are laid out. */
const buildMvhd = (nextTrackId: number): Uint8Array =>
  fullBox(
    "mvhd",
    0,
    0,
    be32(0), // creation
    be32(0), // modification
    be32(1000), // timescale: milliseconds
    be32(0), // duration, patched later
    be32(0x00010000), // rate 1.0
    be16(0x0100), // volume 1.0
    be16(0),
    be32(0),
    be32(0),
    MATRIX.flatMap(be32),
    new Array(24).fill(0),
    be32(nextTrackId)
  );

interface Sample {
  duration: number;
  size: number;
  composition: number;
  sync: boolean;
  /** index into the fragment parts array */
  partIndex: number;
  /** byte offset within parts[partIndex] */
  offset: number;
}

interface Track {
  id: number;
  timescale: number;
  chunks: Sample[][];
  /** handler type: "vide" or "soun" */
  handler: string;
  /** raw tkhd, patched with the real duration later */
  tkhd: Uint8Array;
  mdhd: Uint8Array;
  hdlr: Uint8Array;
  media: Uint8Array;
  dinf: Uint8Array;
  stsd: Uint8Array;
}

const patchDuration = (bytes: Uint8Array, at: number, width: 32 | 64, value: number): void => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (width === 64) view.setBigUint64(at, BigInt(Math.max(0, Math.round(value))));
  else view.setUint32(at, Math.min(0xffffffff, Math.max(0, Math.round(value))));
};

const readTracks = (bytes: Uint8Array, moov: Box): Track[] | null => {
  const tracks: Track[] = [];
  for (const trak of boxes(bytes, moov.body, moov.end).filter((item) => item.type === "trak")) {
    const kids = boxes(bytes, trak.body, trak.end);
    const tkhd = find(kids, "tkhd");
    const mdia = find(kids, "mdia");
    if (!tkhd || !mdia) return null;
    const media = boxes(bytes, mdia.body, mdia.end);
    const mdhd = find(media, "mdhd");
    const hdlr = find(media, "hdlr");
    const minf = find(media, "minf");
    if (!mdhd || !hdlr || !minf) return null;

    const minfKids = boxes(bytes, minf.body, minf.end);
    const stbl = find(minfKids, "stbl");
    const dinf = find(minfKids, "dinf");
    const mediaHeader = find(minfKids, "vmhd") ?? find(minfKids, "smhd");
    if (!stbl || !dinf || !mediaHeader) return null;
    const stsd = find(boxes(bytes, stbl.body, stbl.end), "stsd");
    if (!stsd) return null;

    const tkhdVersion = bytes[tkhd.body];
    const mdhdVersion = bytes[mdhd.body];
    tracks.push({
      id: u32(bytes, tkhd.body + (tkhdVersion === 1 ? 20 : 12)),
      timescale: u32(bytes, mdhd.body + (mdhdVersion === 1 ? 20 : 12)),
      chunks: [],
      handler: text(bytes, hdlr.body + 8),
      // Copied whole and patched, so flags, matrix, language and the codec
      // description (avcC/esds) stay byte-identical to what mux.js produced.
      tkhd: bytes.slice(tkhd.start, tkhd.end),
      mdhd: bytes.slice(mdhd.start, mdhd.end),
      hdlr: bytes.slice(hdlr.start, hdlr.end),
      media: bytes.slice(mediaHeader.start, mediaHeader.end),
      dinf: bytes.slice(dinf.start, dinf.end),
      stsd: bytes.slice(stsd.start, stsd.end),
    });
  }
  return tracks.length ? tracks : null;
};

const readFragmentsFromPart = (
  bytes: Uint8Array,
  partIndex: number,
  tracks: Map<number, Track>
): boolean => {
  for (const moof of boxes(bytes, 0, bytes.length).filter((item) => item.type === "moof")) {
    for (const traf of boxes(bytes, moof.body, moof.end).filter((item) => item.type === "traf")) {
      const kids = boxes(bytes, traf.body, traf.end);
      const tfhd = find(kids, "tfhd");
      if (!tfhd) return false;
      const track = tracks.get(u32(bytes, tfhd.body + 4));
      if (!track) return false;

      const tfhdFlags = u32(bytes, tfhd.body) & 0xffffff;
      let at = tfhd.body + 8;
      let base = moof.start;
      if (tfhdFlags & 0x1) {
        base = u32(bytes, at);
        at += 4;
      }
      if (tfhdFlags & 0x2) at += 4;
      let defaultDuration = 0;
      let defaultSize = 0;
      let defaultFlags = 0;
      if (tfhdFlags & 0x8) {
        defaultDuration = u32(bytes, at);
        at += 4;
      }
      if (tfhdFlags & 0x10) {
        defaultSize = u32(bytes, at);
        at += 4;
      }
      if (tfhdFlags & 0x20) {
        defaultFlags = u32(bytes, at);
        at += 4;
      }

      const tfdt = find(kids, "tfdt");
      // Where this fragment says its first sample starts. Kept because a
      // future `ctts` reconstruction needs it, but the tables below are built
      // from durations only, so nothing reads it yet — hence `_`.
      let _decodeTime = tfdt ? (bytes[tfdt.body] === 1 ? u64(bytes, tfdt.body + 4) : u32(bytes, tfdt.body + 4)) : 0;

      for (const trun of kids.filter((item) => item.type === "trun")) {
        const version = bytes[trun.body];
        const trunFlags = u32(bytes, trun.body) & 0xffffff;
        const count = u32(bytes, trun.body + 4);
        let cursor = trun.body + 8;
        let data = base;
        if (trunFlags & 0x1) {
          data = base + i32(bytes, cursor);
          cursor += 4;
        }
        let firstFlags = defaultFlags;
        if (trunFlags & 0x4) {
          firstFlags = u32(bytes, cursor);
          cursor += 4;
        }

        const chunk: Sample[] = [];
        for (let index = 0; index < count; index += 1) {
          const duration = trunFlags & 0x100 ? u32(bytes, cursor) : defaultDuration;
          if (trunFlags & 0x100) cursor += 4;
          const size = trunFlags & 0x200 ? u32(bytes, cursor) : defaultSize;
          if (trunFlags & 0x200) cursor += 4;
          const flags =
            trunFlags & 0x400 ? u32(bytes, cursor) : index === 0 ? firstFlags : defaultFlags;
          if (trunFlags & 0x400) cursor += 4;
          let composition = 0;
          if (trunFlags & 0x800) {
            composition = version === 1 ? i32(bytes, cursor) : u32(bytes, cursor);
            cursor += 4;
          }
          if (!size || data + size > bytes.length) return false;
          chunk.push({
            duration,
            size,
            composition,
            sync: (flags & 0x00010000) === 0,
            partIndex,
            offset: data,
          });
          data += size;
          _decodeTime += duration;
        }
        if (chunk.length) track.chunks.push(chunk);
      }
    }
  }
  return true;
};

interface BuiltStbl {
  stbl: Uint8Array;
  /** byte offset of the first 32-bit chunk offset inside `stbl` */
  stcoEntriesOffset: number;
}

const buildStbl = (stsd: Uint8Array, chunks: Sample[][]): BuiltStbl => {
  const sttsRuns: number[] = [];
  const cttsRuns: number[] = [];
  let sampleCount = 0;
  let syncCount = 0;
  let needsCtts = false;
  let signedCtts = false;

  for (const chunk of chunks) {
    for (const sample of chunk) {
      sampleCount += 1;
      if (sample.sync) syncCount += 1;

      if (sttsRuns.length > 0 && sttsRuns[sttsRuns.length - 1] === sample.duration) {
        sttsRuns[sttsRuns.length - 2] += 1;
      } else {
        sttsRuns.push(1, sample.duration);
      }

      const comp = sample.composition;
      if (comp !== 0) {
        needsCtts = true;
        if (comp < 0) signedCtts = true;
      }
      if (cttsRuns.length > 0 && cttsRuns[cttsRuns.length - 1] === comp) {
        cttsRuns[cttsRuns.length - 2] += 1;
      } else {
        cttsRuns.push(1, comp);
      }
    }
  }

  const sttsEntryCount = sttsRuns.length / 2;
  const sttsBox = allocFullBox("stts", 0, 0, 4 + sttsEntryCount * 8);
  sttsBox.view.setUint32(12, sttsEntryCount);
  for (let i = 0, at = 16; i < sttsRuns.length; i += 2, at += 8) {
    sttsBox.view.setUint32(at, sttsRuns[i]);
    sttsBox.view.setUint32(at + 4, sttsRuns[i + 1]);
  }

  let cttsBytes: Uint8Array | null = null;
  if (needsCtts) {
    const cttsEntryCount = cttsRuns.length / 2;
    const cttsBox = allocFullBox("ctts", signedCtts ? 1 : 0, 0, 4 + cttsEntryCount * 8);
    cttsBox.view.setUint32(12, cttsEntryCount);
    if (signedCtts) {
      for (let i = 0, at = 16; i < cttsRuns.length; i += 2, at += 8) {
        cttsBox.view.setUint32(at, cttsRuns[i]);
        cttsBox.view.setInt32(at + 4, cttsRuns[i + 1]);
      }
    } else {
      for (let i = 0, at = 16; i < cttsRuns.length; i += 2, at += 8) {
        cttsBox.view.setUint32(at, cttsRuns[i]);
        cttsBox.view.setUint32(at + 4, cttsRuns[i + 1]);
      }
    }
    cttsBytes = cttsBox.bytes;
  }

  const needsStss = syncCount > 0 && syncCount !== sampleCount;
  const stssBox = needsStss ? allocFullBox("stss", 0, 0, 4 + syncCount * 4) : null;
  if (stssBox) stssBox.view.setUint32(12, syncCount);

  // One chunk per fragment: a fragment is what mux.js already grouped, and it
  // gives a player somewhere sensible to seek to.
  const stscBox = allocFullBox("stsc", 0, 0, 4 + chunks.length * 12);
  stscBox.view.setUint32(12, chunks.length);
  for (let i = 0, at = 16; i < chunks.length; i += 1, at += 12) {
    stscBox.view.setUint32(at, i + 1);
    stscBox.view.setUint32(at + 4, chunks[i].length);
    stscBox.view.setUint32(at + 8, 1);
  }

  const stszBox = allocFullBox("stsz", 0, 0, 8 + sampleCount * 4);
  stszBox.view.setUint32(12, 0);
  stszBox.view.setUint32(16, sampleCount);
  let stszAt = 20;
  let stssAt = 16;
  let sampleIndex = 0;
  for (const chunk of chunks) {
    for (const sample of chunk) {
      sampleIndex += 1;
      stszBox.view.setUint32(stszAt, sample.size);
      stszAt += 4;
      if (stssBox && sample.sync) {
        stssBox.view.setUint32(stssAt, sampleIndex);
        stssAt += 4;
      }
    }
  }

  // Placeholder chunk offsets; patched in place once `moov.length` is known.
  const stcoBox = allocFullBox("stco", 0, 0, 4 + chunks.length * 4);
  stcoBox.view.setUint32(12, chunks.length);

  const stbl = box(
    "stbl",
    stsd,
    sttsBox.bytes,
    ...(cttsBytes ? [cttsBytes] : []),
    ...(stssBox ? [stssBox.bytes] : []),
    stscBox.bytes,
    stszBox.bytes,
    stcoBox.bytes
  );

  // `stco` is the last child of `stbl`, and its entries begin 16 bytes into `stco`.
  const stcoEntriesOffset = stbl.length - stcoBox.bytes.length + 16;
  return { stbl, stcoEntriesOffset };
};

/**
 * Rebuild a fragmented MP4 as a plain, indexed one.
 * `null` when the input is not a fragmented MP4 this code understands.
 */
/**
 * Why the rebuild gave up, or null when it did not.
 *
 * The fallback is silent by design — the fragmented file still plays, so the
 * download is not lost. But "silent" and "invisible" are not the same thing:
 * this was giving up on long episodes, falling back to exactly the
 * unknown-duration file the module exists to avoid, and nobody could tell
 * from the outside. Recording the reason makes it countable in a field
 * report and assertable in a test.
 */
export interface ProgressiveFailure {
  reason: string;
  at: number;
}

let lastFailure: ProgressiveFailure | null = null;

/** The most recent reason a rebuild returned `null`, for diagnostics. */
export const lastProgressiveFailure = (): ProgressiveFailure | null => lastFailure;

/** Exposed for tests; production never needs to clear it. */
export const resetProgressiveFailure = (): void => {
  lastFailure = null;
};

const giveUp = (reason: string): null => {
  lastFailure = { reason, at: Date.now() };
  return null;
};

/**
 * Rebuild a fragmented MP4 directly from its `init` segment (`ftyp`/`moov`) and
 * `parts` (`moof`/`mdat` fragment chunks) without allocating an intermediate
 * full-episode concatenated buffer. Each entry in `parts` is cleared to
 * `undefined` as soon as its last sample has been copied into the final buffer.
 */
export function fmp4FragmentsToProgressiveMp4(
  init: Uint8Array,
  parts: (Uint8Array | undefined)[]
): Uint8Array | null {
  try {
    const top = boxes(init, 0, init.length);
    const ftyp = find(top, "ftyp");
    const moov = find(top, "moov");
    if (!ftyp || !moov) return giveUp("the file has no ftyp/moov at its start");
    if (!boxes(init, moov.body, moov.end).some((item) => item.type === "mvex")) {
      return giveUp("the file is already indexed");
    }

    const parsed = readTracks(init, moov);
    if (!parsed) return giveUp("a track is missing a table this rebuild needs");
    const byId = new Map(parsed.map((track) => [track.id, track]));

    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex];
      if (!part || !part.length) continue;
      if (!readFragmentsFromPart(part, partIndex, byId)) {
        return giveUp("a fragment names a track that is not in moov");
      }
    }
    if (![...byId.values()].every((track) => track.chunks.length > 0)) {
      return giveUp("a fragment names a track that is not in moov");
    }

    // Compute per-track chunk byte sizes, durations, total media bytes, and
    // per-part sample reference counts in one pass without flattening chunks.
    const remainingRefs = new Uint32Array(parts.length);
    let mediaBytes = 0;
    let longestMs = 0;
    let maxTrackId = 0;

    const layouts: TrackLayout[] = [];
    for (const track of parsed) {
      if (track.id > maxTrackId) maxTrackId = track.id;
      const chunkSizes = new Array<number>(track.chunks.length);
      let duration = 0;
      for (let i = 0; i < track.chunks.length; i += 1) {
        const chunk = track.chunks[i];
        let chunkBytes = 0;
        for (const sample of chunk) {
          chunkBytes += sample.size;
          duration += sample.duration;
          remainingRefs[sample.partIndex] += 1;
        }
        chunkSizes[i] = chunkBytes;
        mediaBytes += chunkBytes;
      }
      longestMs = Math.max(longestMs, (duration / track.timescale) * 1000);
      layouts.push({ track, chunkSizes, duration });
    }

    // Build `moov` once with placeholder `stco` entries and record each track's
    // `stco` table byte offset within `moov`, then patch offsets in place.
    const mvhd = buildMvhd(maxTrackId + 1);
    const traks: Uint8Array[] = new Array(layouts.length);
    const stcoOffsetsInMoov: number[] = new Array(layouts.length);
    let trakOffsetInMoov = 8 + mvhd.length;
    for (let i = 0; i < layouts.length; i += 1) {
      const built = buildTrak(layouts[i].track);
      traks[i] = built.trak;
      stcoOffsetsInMoov[i] = trakOffsetInMoov + built.stcoEntriesOffset;
      trakOffsetInMoov += built.trak.length;
    }
    const moovBox = box("moov", mvhd, ...traks);

    const head = ftyp.end - ftyp.start;
    const mdatHeader = 8;
    const start = head + moovBox.length + mdatHeader;

    if (mediaBytes + mdatHeader > 0xffffffff) {
      return giveUp(
        `the media box size (${mediaBytes + mdatHeader} bytes) outgrew 32 bits`
      );
    }

    // Verify every final chunk offset fits in 32 bits before mutating `parts`
    // or allocating the output buffer, and patch `stco` entries in place.
    const moovView = new DataView(moovBox.buffer, moovBox.byteOffset, moovBox.byteLength);
    let chunkOffset = start;
    for (let i = 0; i < layouts.length; i += 1) {
      const { chunkSizes } = layouts[i];
      let stcoAt = stcoOffsetsInMoov[i];
      for (let j = 0; j < chunkSizes.length; j += 1) {
        if (chunkOffset > 0xffffffff) {
          return giveUp(
            `chunk offset (${chunkOffset}) outgrew 32 bits`
          );
        }
        moovView.setUint32(stcoAt, chunkOffset);
        stcoAt += 4;
        chunkOffset += chunkSizes[j];
      }
    }

    // One allocation for the whole file: copy samples directly from each
    // fragment chunk and release each fragment reference once all of its
    // samples have been written, capping peak heap at <= 2x episode size.
    const out = new Uint8Array(head + moovBox.length + mdatHeader + mediaBytes);
    const view = new DataView(out.buffer);
    out.set(init.subarray(ftyp.start, ftyp.end), 0);
    out.set(moovBox, head);

    let at = head + moovBox.length;
    view.setUint32(at, mediaBytes + mdatHeader);
    writeType(out, at + 4, "mdat");
    at += mdatHeader;
    for (const layout of layouts) {
      for (const chunk of layout.track.chunks) {
        for (const sample of chunk) {
          const part = parts[sample.partIndex];
          if (!part) return giveUp("a fragment buffer was released before its samples were copied");
          out.set(part.subarray(sample.offset, sample.offset + sample.size), at);
          at += sample.size;
          remainingRefs[sample.partIndex] -= 1;
          if (remainingRefs[sample.partIndex] === 0) {
            parts[sample.partIndex] = undefined;
          }
        }
      }
    }

    // Patch the durations now that they are known (the header is a copy).
    patchDurations(out, longestMs, layouts);
    lastFailure = null;
    return out;
  } catch (problem) {
    return giveUp(problem instanceof Error ? problem.message : "unreadable file");
  }
}

export function fmp4ToProgressiveMp4(source: Uint8Array): Uint8Array | null {
  return fmp4FragmentsToProgressiveMp4(source, [source]);
}

interface TrackLayout {
  track: Track;
  chunkSizes: number[];
  duration: number;
}

interface BuiltTrak {
  trak: Uint8Array;
  /** byte offset of the first 32-bit chunk offset inside `trak` */
  stcoEntriesOffset: number;
}

const buildTrak = (track: Track): BuiltTrak => {
  const { stbl, stcoEntriesOffset } = buildStbl(track.stsd, track.chunks);
  const minf = box("minf", track.media, track.dinf, stbl);
  const mdia = box("mdia", track.mdhd, track.hdlr, minf);
  const trak = box("trak", track.tkhd, mdia);
  const stcoInTrak =
    8 +
    track.tkhd.length +
    8 +
    track.mdhd.length +
    track.hdlr.length +
    8 +
    track.media.length +
    track.dinf.length +
    stcoEntriesOffset;
  return { trak, stcoEntriesOffset: stcoInTrak };
};

const patchDurations = (
  out: Uint8Array,
  longestMs: number,
  layouts: TrackLayout[]
): void => {
  // moov is the second box in the output.
  const moov = boxes(out, 0, out.length).find((item) => item.type === "moov");
  if (!moov) return;
  const mvhd = child(out, moov, "mvhd");
  if (mvhd) {
    const version = out[mvhd.body];
    const movieTimescale = u32(out, mvhd.body + (version === 1 ? 20 : 12));
    const durationAt = mvhd.body + (version === 1 ? 24 : 16);
    patchDuration(out, durationAt, version === 1 ? 64 : 32, (longestMs / 1000) * movieTimescale);
  }
  let index = 0;
  for (const trak of boxes(out, moov.body, moov.end).filter((item) => item.type === "trak")) {
    const kids = boxes(out, trak.body, trak.end);
    const tkhd = find(kids, "tkhd");
    const mdia = find(kids, "mdia");
    if (!tkhd || !mdia) continue;
    const mdhd = find(boxes(out, mdia.body, mdia.end), "mdhd");
    const layout = layouts[index];
    index += 1;
    if (!mdhd || !layout) continue;

    const { duration } = layout;

    const tkhdVersion = out[tkhd.body];
    const movieTimescale = u32(out, mvhd!.body + (out[mvhd!.body] === 1 ? 20 : 12));
    patchDuration(
      out,
      tkhd.body + (tkhdVersion === 1 ? 28 : 20),
      tkhdVersion === 1 ? 64 : 32,
      (duration / layout.track.timescale) * movieTimescale
    );

    const mdhdVersion = out[mdhd.body];
    patchDuration(out, mdhd.body + (mdhdVersion === 1 ? 24 : 16), mdhdVersion === 1 ? 64 : 32, duration);
  }
};

// ─────────────────────────────────────────────────────────────
//  Zero-RAM Streaming Progressive MP4 Builder
//
//  Streams fMP4 fragment payloads directly to a `DiskSink` (Tier 1 FSA,
//  Tier 2 OPFS, Tier 3 SW Stream, or memory fallback) as each fragment
//  arrives, retaining only compact numeric sample metadata (~3 MB for a
//  350 MB / 24-minute episode). On finish(), appends `moov` with exact
//  durations and `stco`/`co64` offsets and patches the 16-byte `mdat`
//  header in place — zero full-file RAM buffering and zero 2x copy.
// ─────────────────────────────────────────────────────────────

interface StreamingTrackState {
  id: number;
  timescale: number;
  handler: string;
  tkhd: Uint8Array;
  mdhd: Uint8Array;
  hdlr: Uint8Array;
  media: Uint8Array;
  dinf: Uint8Array;
  stsd: Uint8Array;
  /** Per-chunk exact file byte offset inside `mdat` */
  chunkOffsets: number[];
  /** Per-chunk sample count */
  chunkSampleCounts: number[];
  /** Flat sample metadata arrays (compact numeric storage, zero Uint8Array retention) */
  sttsRuns: number[];
  cttsRuns: number[];
  needsCtts: boolean;
  signedCtts: boolean;
  sampleSizes: number[];
  syncIndices: number[];
  sampleCount: number;
  duration: number;
}

const buildStreamingStbl = (track: StreamingTrackState): Uint8Array => {
  const sttsEntryCount = track.sttsRuns.length / 2;
  const sttsBox = allocFullBox("stts", 0, 0, 4 + sttsEntryCount * 8);
  sttsBox.view.setUint32(12, sttsEntryCount);
  for (let i = 0, at = 16; i < track.sttsRuns.length; i += 2, at += 8) {
    sttsBox.view.setUint32(at, track.sttsRuns[i]);
    sttsBox.view.setUint32(at + 4, track.sttsRuns[i + 1]);
  }

  let cttsBytes: Uint8Array | null = null;
  if (track.needsCtts) {
    const cttsEntryCount = track.cttsRuns.length / 2;
    const cttsBox = allocFullBox("ctts", track.signedCtts ? 1 : 0, 0, 4 + cttsEntryCount * 8);
    cttsBox.view.setUint32(12, cttsEntryCount);
    if (track.signedCtts) {
      for (let i = 0, at = 16; i < track.cttsRuns.length; i += 2, at += 8) {
        cttsBox.view.setUint32(at, track.cttsRuns[i]);
        cttsBox.view.setInt32(at + 4, track.cttsRuns[i + 1]);
      }
    } else {
      for (let i = 0, at = 16; i < track.cttsRuns.length; i += 2, at += 8) {
        cttsBox.view.setUint32(at, track.cttsRuns[i]);
        cttsBox.view.setUint32(at + 4, track.cttsRuns[i + 1]);
      }
    }
    cttsBytes = cttsBox.bytes;
  }

  const syncCount = track.syncIndices.length;
  const needsStss = syncCount > 0 && syncCount !== track.sampleCount;
  const stssBox = needsStss ? allocFullBox("stss", 0, 0, 4 + syncCount * 4) : null;
  if (stssBox) {
    stssBox.view.setUint32(12, syncCount);
    for (let i = 0, at = 16; i < syncCount; i += 1, at += 4) {
      stssBox.view.setUint32(at, track.syncIndices[i]);
    }
  }

  const chunkCount = track.chunkOffsets.length;
  const stscBox = allocFullBox("stsc", 0, 0, 4 + chunkCount * 12);
  stscBox.view.setUint32(12, chunkCount);
  for (let i = 0, at = 16; i < chunkCount; i += 1, at += 12) {
    stscBox.view.setUint32(at, i + 1);
    stscBox.view.setUint32(at + 4, track.chunkSampleCounts[i]);
    stscBox.view.setUint32(at + 8, 1);
  }

  const stszBox = allocFullBox("stsz", 0, 0, 8 + track.sampleCount * 4);
  stszBox.view.setUint32(12, 0);
  stszBox.view.setUint32(16, track.sampleCount);
  for (let i = 0, at = 20; i < track.sampleCount; i += 1, at += 4) {
    stszBox.view.setUint32(at, track.sampleSizes[i]);
  }

  const needsCo64 = track.chunkOffsets.some((off) => off > 0xffffffff);
  let offsetBoxBytes: Uint8Array;
  if (needsCo64) {
    const co64Box = allocFullBox("co64", 0, 0, 4 + chunkCount * 8);
    co64Box.view.setUint32(12, chunkCount);
    for (let i = 0, at = 16; i < chunkCount; i += 1, at += 8) {
      const val = track.chunkOffsets[i];
      co64Box.view.setUint32(at, Math.floor(val / 0x100000000));
      co64Box.view.setUint32(at + 4, val >>> 0);
    }
    offsetBoxBytes = co64Box.bytes;
  } else {
    const stcoBox = allocFullBox("stco", 0, 0, 4 + chunkCount * 4);
    stcoBox.view.setUint32(12, chunkCount);
    for (let i = 0, at = 16; i < chunkCount; i += 1, at += 4) {
      stcoBox.view.setUint32(at, track.chunkOffsets[i]);
    }
    offsetBoxBytes = stcoBox.bytes;
  }

  return box(
    "stbl",
    track.stsd,
    sttsBox.bytes,
    ...(cttsBytes ? [cttsBytes] : []),
    ...(stssBox ? [stssBox.bytes] : []),
    stscBox.bytes,
    stszBox.bytes,
    offsetBoxBytes
  );
};

export class StreamingMp4Builder {
  private readonly sink: DiskSink;
  private readonly streamingProgressive: boolean;
  private tracks: StreamingTrackState[] = [];
  private byId = new Map<number, StreamingTrackState>();
  private initialized = false;
  private fmp4Passthrough = false;
  private mdatHeaderOffset = 0;
  private currentFileOffset = 0;
  private mediaBytes = 0;
  private fragmentCount = 0;
  private disposed = false;

  constructor(sink: DiskSink) {
    this.sink = sink;
    this.streamingProgressive = sink.supportsRandomAccess;
  }

  get hasInit(): boolean {
    return this.initialized;
  }

  get bytesWritten(): number {
    return this.sink.bytesWritten;
  }

  async pushInit(init: Uint8Array): Promise<boolean> {
    if (this.disposed || this.initialized) return this.initialized;

    const top = boxes(init, 0, init.length);
    const ftyp = find(top, "ftyp");
    const moov = find(top, "moov");
    if (!ftyp || !moov) return false;

    const hasMvex = boxes(init, moov.body, moov.end).some((item) => item.type === "mvex");
    const parsed = this.streamingProgressive && hasMvex ? readTracks(init, moov) : null;

    if (!parsed) {
      // Write-only sink (Tier 3 SW stream) or non-fragmented init: stream fMP4 directly with 0 RAM.
      this.fmp4Passthrough = true;
      await this.sink.write(init);
      this.currentFileOffset += init.byteLength;
      this.initialized = true;
      return true;
    }

    this.tracks = parsed.map((t) => ({
      id: t.id,
      timescale: t.timescale,
      handler: t.handler,
      tkhd: t.tkhd,
      mdhd: t.mdhd,
      hdlr: t.hdlr,
      media: t.media,
      dinf: t.dinf,
      stsd: t.stsd,
      chunkOffsets: [],
      chunkSampleCounts: [],
      sttsRuns: [],
      cttsRuns: [],
      needsCtts: false,
      signedCtts: false,
      sampleSizes: [],
      syncIndices: [],
      sampleCount: 0,
      duration: 0,
    }));
    this.byId = new Map(this.tracks.map((t) => [t.id, t]));

    const ftypBytes = init.subarray(ftyp.start, ftyp.end);
    await this.sink.write(ftypBytes);
    this.mdatHeaderOffset = ftypBytes.byteLength;
    // Reserve 16 bytes for [8-byte free][8-byte 32-bit mdat] (or 16-byte 64-bit mdat largesize).
    await this.sink.write(new Uint8Array(16));
    this.currentFileOffset = ftypBytes.byteLength + 16;
    this.initialized = true;
    return true;
  }

  async pushFragment(bytes: Uint8Array): Promise<boolean> {
    if (this.disposed || !this.initialized || !bytes.byteLength) return false;

    if (this.fmp4Passthrough) {
      await this.sink.write(bytes);
      this.currentFileOffset += bytes.byteLength;
      this.mediaBytes += bytes.byteLength;
      this.fragmentCount += 1;
      return true;
    }

    for (const moof of boxes(bytes, 0, bytes.length).filter((item) => item.type === "moof")) {
      for (const traf of boxes(bytes, moof.body, moof.end).filter((item) => item.type === "traf")) {
        const kids = boxes(bytes, traf.body, traf.end);
        const tfhd = find(kids, "tfhd");
        if (!tfhd) return false;
        const track = this.byId.get(u32(bytes, tfhd.body + 4));
        if (!track) return false;

        const tfhdFlags = u32(bytes, tfhd.body) & 0xffffff;
        let at = tfhd.body + 8;
        let base = moof.start;
        if (tfhdFlags & 0x1) {
          base = u32(bytes, at);
          at += 4;
        }
        if (tfhdFlags & 0x2) at += 4;
        let defaultDuration = 0;
        let defaultSize = 0;
        let defaultFlags = 0;
        if (tfhdFlags & 0x8) {
          defaultDuration = u32(bytes, at);
          at += 4;
        }
        if (tfhdFlags & 0x10) {
          defaultSize = u32(bytes, at);
          at += 4;
        }
        if (tfhdFlags & 0x20) {
          defaultFlags = u32(bytes, at);
          at += 4;
        }

        for (const trun of kids.filter((item) => item.type === "trun")) {
          const version = bytes[trun.body];
          const trunFlags = u32(bytes, trun.body) & 0xffffff;
          const count = u32(bytes, trun.body + 4);
          if (!count) continue;

          let cursor = trun.body + 8;
          let data = base;
          if (trunFlags & 0x1) {
            data = base + i32(bytes, cursor);
            cursor += 4;
          }
          let firstFlags = defaultFlags;
          if (trunFlags & 0x4) {
            firstFlags = u32(bytes, cursor);
            cursor += 4;
          }

          const chunkStartInFragment = data;
          let chunkBytes = 0;
          const chunkFileOffset = this.currentFileOffset;

          for (let index = 0; index < count; index += 1) {
            const duration = trunFlags & 0x100 ? u32(bytes, cursor) : defaultDuration;
            if (trunFlags & 0x100) cursor += 4;
            const size = trunFlags & 0x200 ? u32(bytes, cursor) : defaultSize;
            if (trunFlags & 0x200) cursor += 4;
            const flags =
              trunFlags & 0x400 ? u32(bytes, cursor) : index === 0 ? firstFlags : defaultFlags;
            if (trunFlags & 0x400) cursor += 4;
            let composition = 0;
            if (trunFlags & 0x800) {
              composition = version === 1 ? i32(bytes, cursor) : u32(bytes, cursor);
              cursor += 4;
            }
            if (!size || data + size > bytes.length) return false;

            track.sampleCount += 1;
            track.duration += duration;
            track.sampleSizes.push(size);
            if ((flags & 0x00010000) === 0) {
              track.syncIndices.push(track.sampleCount);
            }

            const stts = track.sttsRuns;
            if (stts.length > 0 && stts[stts.length - 1] === duration) {
              stts[stts.length - 2] += 1;
            } else {
              stts.push(1, duration);
            }

            if (composition !== 0) {
              track.needsCtts = true;
              if (composition < 0) track.signedCtts = true;
            }
            const ctts = track.cttsRuns;
            if (ctts.length > 0 && ctts[ctts.length - 1] === composition) {
              ctts[ctts.length - 2] += 1;
            } else {
              ctts.push(1, composition);
            }

            data += size;
            chunkBytes += size;
          }

          // Stream the entire contiguous sample run for this trun directly to disk!
          await this.sink.write(bytes.subarray(chunkStartInFragment, chunkStartInFragment + chunkBytes));
          track.chunkOffsets.push(chunkFileOffset);
          track.chunkSampleCounts.push(count);
          this.currentFileOffset += chunkBytes;
          this.mediaBytes += chunkBytes;
          this.fragmentCount += 1;
        }
      }
    }
    return true;
  }

  async finish(): Promise<DiskSinkResult | null> {
    if (this.disposed || !this.initialized || this.fragmentCount === 0) {
      return null;
    }
    try {
      if (!this.fmp4Passthrough) {
        let maxTrackId = 0;
        let longestMs = 0;
        for (const track of this.tracks) {
          if (track.id > maxTrackId) maxTrackId = track.id;
          if (track.timescale > 0) {
            longestMs = Math.max(longestMs, (track.duration / track.timescale) * 1000);
          }
        }

        const mvhd = buildMvhd(maxTrackId + 1);
        const mvhdVersion = mvhd[8];
        const movieTimescale = u32(mvhd, 8 + (mvhdVersion === 1 ? 20 : 12));
        patchDuration(
          mvhd,
          8 + (mvhdVersion === 1 ? 24 : 16),
          mvhdVersion === 1 ? 64 : 32,
          (longestMs / 1000) * movieTimescale
        );

        const traks: Uint8Array[] = [];
        for (const track of this.tracks) {
          if (!track.chunkOffsets.length) continue;
          const tkhd = track.tkhd.slice();
          const tkhdVersion = tkhd[8];
          patchDuration(
            tkhd,
            8 + (tkhdVersion === 1 ? 28 : 20),
            tkhdVersion === 1 ? 64 : 32,
            track.timescale > 0 ? (track.duration / track.timescale) * movieTimescale : 0
          );

          const mdhd = track.mdhd.slice();
          const mdhdVersion = mdhd[8];
          patchDuration(
            mdhd,
            8 + (mdhdVersion === 1 ? 24 : 16),
            mdhdVersion === 1 ? 64 : 32,
            track.duration
          );

          const stbl = buildStreamingStbl(track);
          const minf = box("minf", track.media, track.dinf, stbl);
          const mdia = box("mdia", mdhd, track.hdlr, minf);
          traks.push(box("trak", tkhd, mdia));
        }

        if (!traks.length) return null;
        const moovBox = box("moov", mvhd, ...traks);
        await this.sink.write(moovBox);

        // Patch the 16-byte reserved slot at `mdatHeaderOffset`:
        // - Standard 32-bit `mdat` preceded by an 8-byte `free` box when < 4 GiB
        // - Standard 64-bit ISO BMFF `mdat` largesize header when >= 4 GiB
        const header16 = new Uint8Array(16);
        const hv = new DataView(header16.buffer);
        if (this.mediaBytes + 8 <= 0xffffffff) {
          hv.setUint32(0, 8);
          writeType(header16, 4, "free");
          hv.setUint32(8, this.mediaBytes + 8);
          writeType(header16, 12, "mdat");
        } else {
          const totalMdat = this.mediaBytes + 16;
          hv.setUint32(0, 1);
          writeType(header16, 4, "mdat");
          hv.setUint32(8, Math.floor(totalMdat / 0x100000000));
          hv.setUint32(12, totalMdat >>> 0);
        }
        await this.sink.writeAt(this.mdatHeaderOffset, header16);
      }

      this.releaseMetadata();
      const result = await this.sink.finalize();
      this.disposed = true;
      return result;
    } catch {
      return null;
    }
  }

  async abort(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseMetadata();
    await this.sink.abort();
  }

  private releaseMetadata(): void {
    this.tracks = [];
    this.byId.clear();
  }
}
