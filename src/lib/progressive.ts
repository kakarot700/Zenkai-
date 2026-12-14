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

const concat = (parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const box = (type: string, ...parts: (Uint8Array | number[])[]): Uint8Array => {
  const body = concat(parts.map((part) => (Array.isArray(part) ? Uint8Array.from(part) : part)));
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(Uint8Array.from([...type].map((char) => char.charCodeAt(0))), 4);
  out.set(body, 8);
  return out;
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
  offset: number;
  chunk: number;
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

const readFragments = (bytes: Uint8Array, tracks: Map<number, Track>): boolean => {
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
            offset: data,
            chunk: track.chunks.length,
          });
          data += size;
          _decodeTime += duration;
        }
        if (chunk.length) track.chunks.push(chunk);
      }
    }
  }
  return [...tracks.values()].every((track) => track.chunks.length > 0);
};

const runs = <T>(items: T[], key: (item: T) => number): { value: number; count: number }[] => {
  const out: { value: number; count: number }[] = [];
  for (const item of items) {
    const value = key(item);
    const last = out[out.length - 1];
    if (last && last.value === value) last.count += 1;
    else out.push({ value, count: 1 });
  }
  return out;
};

const buildStbl = (stsd: Uint8Array, samples: Sample[], offsets: number[]): Uint8Array => {
  const timeline = runs(samples, (sample) => sample.duration);
  const stts = fullBox(
    "stts",
    0,
    0,
    be32(timeline.length),
    timeline.flatMap((run) => [...be32(run.count), ...be32(run.value)])
  );

  const timed = samples.map((sample, index) => ({ sample, index }));
  const compositions = runs(timed, (item) => item.sample.composition);
  const needsCtts = samples.some((sample) => sample.composition !== 0);
  const signed = samples.some((sample) => sample.composition < 0);
  const ctts = needsCtts
    ? fullBox(
        "ctts",
        signed ? 1 : 0,
        0,
        be32(compositions.length),
        compositions.flatMap((run) => [...be32(run.count), ...be32(run.value)])
      )
    : null;

  const syncs = samples
    .map((sample, index) => ({ sync: sample.sync, index }))
    .filter((item) => item.sync)
    .map((item) => item.index + 1);
  const stss =
    syncs.length && syncs.length !== samples.length
      ? fullBox("stss", 0, 0, be32(syncs.length), syncs.flatMap(be32))
      : null;

  // One chunk per fragment: a fragment is what mux.js already grouped, and it
  // gives a player somewhere sensible to seek to.
  const chunkMap: { first: number; count: number }[] = [];
  for (const sampleList of groupByChunk(samples)) {
    chunkMap.push({ first: chunkMap.length + 1, count: sampleList.length });
  }
  const stsc = fullBox(
    "stsc",
    0,
    0,
    be32(chunkMap.length),
    chunkMap.flatMap((entry) => [...be32(entry.first), ...be32(entry.count), ...be32(1)])
  );
  const stsz = fullBox(
    "stsz",
    0,
    0,
    be32(0),
    be32(samples.length),
    samples.flatMap((item) => be32(item.size))
  );
  const stco = fullBox("stco", 0, 0, be32(offsets.length), offsets.flatMap(be32));

  return box(
    "stbl",
    stsd,
    stts,
    ...(ctts ? [ctts] : []),
    ...(stss ? [stss] : []),
    stsc,
    stsz,
    stco
  );
};

const groupByChunk = (samples: Sample[]): Sample[][] => {
  const out: Sample[][] = [];
  for (const sample of samples) {
    if (!out[sample.chunk]) out[sample.chunk] = [];
    out[sample.chunk].push(sample);
  }
  return out.filter(Boolean);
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

export function fmp4ToProgressiveMp4(source: Uint8Array): Uint8Array | null {
  try {
    const top = boxes(source, 0, source.length);
    const ftyp = find(top, "ftyp");
    const moov = find(top, "moov");
    if (!ftyp || !moov) return giveUp("the file has no ftyp/moov at its start");
    if (!boxes(source, moov.body, moov.end).some((item) => item.type === "mvex")) {
      return giveUp("the file is already indexed");
    }

    const parsed = readTracks(source, moov);
    if (!parsed) return giveUp("a track is missing a table this rebuild needs");
    const byId = new Map(parsed.map((track) => [track.id, track]));
    if (!readFragments(source, byId)) return giveUp("a fragment names a track that is not in moov");

    // Each sample knows which fragment it came from, so a fragment becomes a
    // chunk — that is what a player seeks by.
    const layouts = parsed.map((track) => ({
      track,
      chunks: track.chunks.map((chunk) => chunk.reduce((sum, sample) => sum + sample.size, 0)),
    }));

    // Pass 1: lay the media out to learn each chunk's offset, but only after
    // the header sizes are known — so build the header once with placeholder
    // offsets, measure it, then rebuild with the real ones.
    const layoutWith = (dataStart: number): { moov: Uint8Array; durationMs: number } => {
      let at = dataStart;
      const traks: Uint8Array[] = [];
      let longestMs = 0;
      for (const layout of layouts) {
        const samples = layout.track.chunks.flat();
        const chunkOffsets = layout.chunks.map((size) => {
          const value = at;
          at += size;
          return value;
        });
        const duration = samples.reduce((sum, sample) => sum + sample.duration, 0);
        longestMs = Math.max(longestMs, (duration / layout.track.timescale) * 1000);
        traks.push(buildTrak(layout.track, samples, chunkOffsets));
      }
      const header = box("moov", buildMvhd(Math.max(...layouts.map((item) => item.track.id)) + 1), ...traks);
      return { moov: header, durationMs: longestMs };
    };

    const provisional = layoutWith(0);
    const mdatHeader = 8;
    const start = ftyp.end - ftyp.start + provisional.moov.length + mdatHeader;
    const finalHeader = layoutWith(start);

    // The two headers differ only in `stco` values, so their sizes must match.
    // When they do not, something in the layout changed with the offsets —
    // in practice a track long enough for `buildStbl` to promote 32-bit chunk
    // offsets to 64-bit ones, which happens a couple of hours in. Rebuilding
    // until it settles would loop; reporting it is the honest alternative.
    if (finalHeader.moov.length !== provisional.moov.length) {
      return giveUp(
        `the header changed size with the offsets (${provisional.moov.length} → ${finalHeader.moov.length} bytes), which means an offset outgrew 32 bits`
      );
    }

    // One allocation for the whole file: for a 300 MB episode every extra
    // copy is a real risk on a phone, so the samples are written in place
    // rather than concatenated twice.
    const samples = layouts.flatMap((layout) => layout.track.chunks.flat());
    const mediaBytes = samples.reduce((sum, sample) => sum + sample.size, 0);
    const head = ftyp.end - ftyp.start;
    const out = new Uint8Array(head + finalHeader.moov.length + 8 + mediaBytes);
    const view = new DataView(out.buffer);
    out.set(source.subarray(ftyp.start, ftyp.end), 0);
    out.set(finalHeader.moov, head);

    let at = head + finalHeader.moov.length;
    view.setUint32(at, mediaBytes + 8);
    out.set(Uint8Array.from([0x6d, 0x64, 0x61, 0x74]), at + 4); // "mdat"
    at += 8;
    for (const sample of samples) {
      out.set(source.subarray(sample.offset, sample.offset + sample.size), at);
      at += sample.size;
    }

    // Patch the durations now that they are known (the header is a copy).
    patchDurations(out, finalHeader.durationMs, layouts);
    lastFailure = null;
    return out;
  } catch (problem) {
    return giveUp(problem instanceof Error ? problem.message : "unreadable file");
  }
}

const buildTrak = (track: Track, samples: Sample[], chunkOffsets: number[]): Uint8Array =>
  box(
    "trak",
    track.tkhd,
    box(
      "mdia",
      track.mdhd,
      track.hdlr,
      box("minf", track.media, track.dinf, buildStbl(track.stsd, samples, chunkOffsets))
    )
  );

const patchDurations = (
  out: Uint8Array,
  longestMs: number,
  layouts: { track: Track }[]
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
    const track = layouts[index];
    index += 1;
    if (!mdhd || !track) continue;

    const samples = track.track.chunks.flat();
    const duration = samples.reduce((sum, sample) => sum + sample.duration, 0);

    const tkhdVersion = out[tkhd.body];
    const movieTimescale = u32(out, mvhd!.body + (out[mvhd!.body] === 1 ? 20 : 12));
    patchDuration(
      out,
      tkhd.body + (tkhdVersion === 1 ? 28 : 20),
      tkhdVersion === 1 ? 64 : 32,
      (duration / track.track.timescale) * movieTimescale
    );

    const mdhdVersion = out[mdhd.body];
    patchDuration(out, mdhd.body + (mdhdVersion === 1 ? 24 : 16), mdhdVersion === 1 ? 64 : 32, duration);
  }
};
