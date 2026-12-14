// ─────────────────────────────────────────────────────────────
//  Subtitles for both Otaku's custom player overlay and offline downloads.
//
//  HLS carries WebVTT side files, not burned-in text.
//  - `parseVttCues` parses WebVTT/SRT safely into plain text cues so Otaku's
//    own player renders fully customizable subtitles with zero raw HTML.
//  - `shiftVtt` moves cue timestamps for clipped `.vtt` downloads.
// ─────────────────────────────────────────────────────────────

export interface SubtitleTrack {
  url: string;
  label: string;
}

export interface SubtitleSegment {
  text: string;
  italic?: boolean;
}

export interface VttCue {
  start: number;
  end: number;
  text: string;
  /** Safe structured lines preserving `<i>` narration/thought italics without raw HTML. */
  lines?: SubtitleSegment[][];
}

/** English first, then anything that looks like the audio track's language. */
export function pickSubtitleTrack(tracks: SubtitleTrack[], lang: "sub" | "dub"): SubtitleTrack | null {
  if (!tracks.length) return null;
  const english = tracks.find((track) => /english|^en\b|eng/i.test(track.label));
  if (english) return english;
  const fallback = tracks.find((track) => lang === "dub" && /dub/i.test(track.label));
  return fallback ?? tracks[0];
}

const TIMING = /^(\d{1,2}):(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[.,](\d{3})/;
const FLEX_TIMING = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{3})/;

const toSeconds = (h: string | undefined, m: string, s: string, ms: string): number =>
  Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;

const stamp = (seconds: number): string => {
  const clamped = Math.max(0, seconds);
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const ms = Math.round((clamped - Math.floor(clamped)) * 1000);
  const pad = (value: number, size = 2) => String(value).padStart(size, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}.${pad(ms, 3)}`;
};

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

/**
 * Parse a single cue line into safe plain-text segments, preserving ONLY
 * `<i>`/`<em>` italic state (common in anime narration & inner thoughts) and
 * stripping every other tag or ASS override safely.
 */
function parseCueLineSegments(raw: string): SubtitleSegment[] {
  const withoutAss = raw.replace(/\{\\[^}]*\}/g, "");
  const tokens = withoutAss.split(/(<\/?(?:i|em)\b[^>]*>)/gi);
  let italic = false;
  const segments: SubtitleSegment[] = [];

  for (const token of tokens) {
    if (!token) continue;
    if (/^<(?:i|em)\b[^>]*>$/i.test(token)) {
      italic = true;
      continue;
    }
    if (/^<\/(?:i|em)\b[^>]*>$/i.test(token)) {
      italic = false;
      continue;
    }
    const stripped = decodeEntities(token.replace(/<[^>]+>/g, ""));
    if (!stripped) continue;
    const prev = segments[segments.length - 1];
    if (prev && Boolean(prev.italic) === italic) {
      prev.text += stripped;
    } else {
      segments.push(italic ? { text: stripped, italic: true } : { text: stripped });
    }
  }

  // Trim outer whitespace cleanly without erasing spaces between inline segments
  if (segments.length) {
    segments[0] = { ...segments[0], text: segments[0].text.replace(/^\s+/, "") };
    const last = segments.length - 1;
    segments[last] = { ...segments[last], text: segments[last].text.replace(/\s+$/, "") };
  }
  return segments.filter((s) => s.text.length > 0);
}

/**
 * Parse a WebVTT (or SRT) file into safe plain-text timed cues for Otaku's
 * custom Subtitle Studio renderer.
 */
export function parseVttCues(text: string): VttCue[] {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const cues: VttCue[] = [];

  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trimEnd());
    if (!lines.length) continue;
    const head = lines[0].trim();
    if (
      !head ||
      head.startsWith("WEBVTT") ||
      head.startsWith("NOTE") ||
      head.startsWith("STYLE") ||
      head.startsWith("REGION")
    ) {
      continue;
    }

    let timingIndex = -1;
    let match: RegExpMatchArray | null = null;
    for (let i = 0; i < Math.min(lines.length, 3); i += 1) {
      const m = lines[i].trim().match(FLEX_TIMING);
      if (m) {
        timingIndex = i;
        match = m;
        break;
      }
    }
    if (!match || timingIndex < 0) continue;

    const start = toSeconds(match[1], match[2], match[3], match[4]);
    const end = toSeconds(match[5], match[6], match[7], match[8]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const parsedLines = lines
      .slice(timingIndex + 1)
      .map(parseCueLineSegments)
      .filter((segs) => segs.length > 0);

    const body = parsedLines.map((segs) => segs.map((s) => s.text).join("")).join("\n");
    if (body) cues.push({ start, end, text: body, lines: parsedLines });
  }

  cues.sort((a, b) => a.start - b.start);
  return cues;
}

/** Return active subtitle cue objects (including safe italic segments) at a timestamp. */
export function activeCueObjectsAt(cues: VttCue[], timeSeconds: number): VttCue[] {
  if (!cues.length || !Number.isFinite(timeSeconds)) return [];
  const active: VttCue[] = [];
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    if (cue.start > timeSeconds) break;
    if (cue.end >= timeSeconds) active.push(cue);
  }
  return active;
}

/** Return all active subtitle lines at a given media timestamp (after offset). */
export function activeCuesAt(cues: VttCue[], timeSeconds: number): string[] {
  return activeCueObjectsAt(cues, timeSeconds).map((cue) => cue.text);
}

/**
 * Move every cue back by `offset` seconds and drop the ones that fell before
 * the cut, so a clip carries only the subtitles it can actually show.
 */
export function shiftVtt(text: string, offset: number): string {
  if (!offset) return text;
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const match = line.match(TIMING);
    if (match) {
      const start = toSeconds(match[1], match[2], match[3], match[4]) - offset;
      const end = toSeconds(match[5], match[6], match[7], match[8]) - offset;
      if (end <= 0) {
        skipping = true;
        continue;
      }
      skipping = false;
      out.push(`${stamp(start)} --> ${stamp(end)}${line.slice(match[0].length)}`);
      continue;
    }
    // A cue that ended before the cut takes its text with it.
    if (skipping) {
      if (!line.trim()) skipping = false;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}
