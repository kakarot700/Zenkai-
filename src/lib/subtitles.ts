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
  bold?: boolean;
  underline?: boolean;
  color?: string;
  ruby?: string;
  voice?: string;
  classes?: string[];
}

export type SubtitleVerticalBand = "top" | "middle" | "bottom";
export type SubtitleTextAlign = "left" | "center" | "right";

export interface VttCue {
  start: number;
  end: number;
  text: string;
  /** Safe structured lines preserving inline formatting and `<ruby>`/`<rt>` without raw HTML. */
  lines?: SubtitleSegment[][];
  /** Vertical placement band derived from cue `line:`, `REGION`, or ASS `\an` hint. */
  band?: SubtitleVerticalBand;
  /** Explicit vertical line percentage (0..100) when specified via WebVTT `line:N%`. */
  line?: number;
  /** Explicit horizontal position percentage (0..100) when specified via WebVTT `position:N%`. */
  position?: number;
  /** Cue text alignment (`left`, `center`, `right`). */
  align?: SubtitleTextAlign;
  /** Cue box width percentage (10..100) when specified via WebVTT `size:N%`. */
  size?: number;
  /** Optional WebVTT `REGION` identifier. */
  region?: string;
}

/** Detect whether a subtitle URL or filename points to an ASS/SSA track. */
export function isAssTrackUrl(urlOrName: string): boolean {
  const clean = urlOrName.trim().split(/[?#]/, 1)[0];
  return /\.(?:ass|ssa)$/i.test(clean);
}

/** Detect whether raw subtitle text is an ASS/SSA script by its section headers. */
export function isAssContent(text: string): boolean {
  if (!text) return false;
  const sample = text.replace(/^\uFEFF/, "").slice(0, 4096);
  return /^\s*\[(?:Script Info|V4\+?\s*Styles|Events)\]/im.test(sample);
}

/** English first, then anything that looks like the audio track's language. */
export function pickSubtitleTrack(tracks: SubtitleTrack[], lang: "sub" | "dub"): SubtitleTrack | null {
  if (!tracks.length) return null;
  const english = tracks.find((track) => /english|^en\b|eng/i.test(track.label));
  if (english) return english;
  const fallback = tracks.find((track) => lang === "dub" && /dub/i.test(track.label));
  return fallback ?? tracks[0];
}

const FLEX_TIMING = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{3})(.*)$/;

const toSeconds = (h: string | undefined, m: string, s: string, ms: string): number =>
  Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;

const stamp = (seconds: number): string => {
  const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalMs = Math.round(clamped * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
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

const VTT_COLOR_MAP: Record<string, string> = {
  white: "#ffffff",
  lime: "#7dff8a",
  cyan: "#7cf0ff",
  red: "#ff6b6b",
  yellow: "#ffe87a",
  magenta: "#ff80ea",
  blue: "#7cb4ff",
  black: "#111111",
  green: "#7dff8a",
  orange: "#ffb366",
  pink: "#ffb8d2",
  gold: "#ffe87a",
  sky: "#b6caff",
  mint: "#a8f0c6",
  rose: "#ffd2e1",
};

interface VttClassStyle {
  color?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}

interface VttRegionDef {
  band?: SubtitleVerticalBand;
  line?: number;
  position?: number;
  size?: number;
}

const SAFE_CSS_COLOR_RE =
  /^(?:#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i;

function sanitizeCssColor(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (VTT_COLOR_MAP[trimmed]) return VTT_COLOR_MAP[trimmed];
  if (SAFE_CSS_COLOR_RE.test(trimmed)) return trimmed;
  return undefined;
}

function parseStyleBlock(blockLines: string[], styles: Map<string, VttClassStyle>): void {
  const body = blockLines.slice(1).join("\n");
  const ruleRe = /::cue\(\s*\.([a-zA-Z0-9_-]+)\s*\)\s*\{([^}]*)\}/gi;
  let match: RegExpExecArray | null;
  while ((match = ruleRe.exec(body)) !== null) {
    const className = match[1].toLowerCase();
    const decls = match[2];
    const current: VttClassStyle = { ...(styles.get(className) ?? {}) };
    for (const part of decls.split(";")) {
      const colonIdx = part.indexOf(":");
      if (colonIdx < 0) continue;
      const prop = part.slice(0, colonIdx).trim().toLowerCase();
      const val = part.slice(colonIdx + 1).trim();
      if (prop === "color") {
        const safeColor = sanitizeCssColor(val);
        if (safeColor) current.color = safeColor;
      } else if (prop === "font-weight" && /^(?:bold|[6-9]00)$/i.test(val)) {
        current.bold = true;
      } else if (prop === "font-style" && /^italic$/i.test(val)) {
        current.italic = true;
      } else if (prop === "text-decoration" && /underline/i.test(val)) {
        current.underline = true;
      }
    }
    styles.set(className, current);
  }
}

function bandFromLinePercent(pct: number): SubtitleVerticalBand {
  if (pct <= 25) return "top";
  if (pct < 75) return "middle";
  return "bottom";
}

function parseRegionBlock(blockLines: string[], regions: Map<string, VttRegionDef>): void {
  let id = "";
  const def: VttRegionDef = {};
  for (let i = 1; i < blockLines.length; i += 1) {
    const line = blockLines[i].trim();
    if (!line) continue;
    for (const token of line.split(/\s+/)) {
      const colonIdx = token.indexOf(":");
      if (colonIdx < 0) continue;
      const key = token.slice(0, colonIdx).toLowerCase();
      const val = token.slice(colonIdx + 1);
      if (key === "id") {
        id = val;
      } else if (key === "width") {
        const num = Number.parseFloat(val);
        if (Number.isFinite(num) && num >= 10 && num <= 100) def.size = num;
      } else if (key === "viewportanchor") {
        const parts = val.split(",");
        if (parts.length === 2) {
          const x = Number.parseFloat(parts[0]);
          const y = Number.parseFloat(parts[1]);
          if (Number.isFinite(x) && x >= 0 && x <= 100) def.position = x;
          if (Number.isFinite(y) && y >= 0 && y <= 100) {
            def.line = y;
            def.band = bandFromLinePercent(y);
          }
        }
      }
    }
  }
  if (id) regions.set(id, def);
}

interface CueLayoutMeta {
  band?: SubtitleVerticalBand;
  line?: number;
  position?: number;
  align?: SubtitleTextAlign;
  size?: number;
  region?: string;
}

function parseCueSettings(
  rawSettings: string,
  regions: Map<string, VttRegionDef>
): CueLayoutMeta {
  const meta: CueLayoutMeta = {};
  const trimmed = rawSettings.trim();
  if (!trimmed) return meta;

  for (const token of trimmed.split(/\s+/)) {
    const colonIdx = token.indexOf(":");
    if (colonIdx < 0) continue;
    const key = token.slice(0, colonIdx).toLowerCase();
    const val = token.slice(colonIdx + 1);

    if (key === "region" && val) {
      meta.region = val;
      const reg = regions.get(val);
      if (reg) {
        if (reg.band && meta.band === undefined) meta.band = reg.band;
        if (reg.line !== undefined && meta.line === undefined) meta.line = reg.line;
        if (reg.position !== undefined && meta.position === undefined) meta.position = reg.position;
        if (reg.size !== undefined && meta.size === undefined) meta.size = reg.size;
      }
    } else if (key === "line") {
      const firstPart = val.split(",")[0];
      if (firstPart.endsWith("%")) {
        const pct = Number.parseFloat(firstPart);
        if (Number.isFinite(pct)) {
          const clamped = Math.max(0, Math.min(100, pct));
          meta.line = clamped;
          meta.band = bandFromLinePercent(clamped);
        }
      } else {
        const lineNum = Number.parseFloat(firstPart);
        if (Number.isFinite(lineNum)) {
          if (lineNum >= 0 && lineNum <= 3) {
            meta.band = "top";
          } else if (lineNum < 0) {
            meta.band = "bottom";
          } else {
            meta.band = "middle";
          }
        }
      }
    } else if (key === "position") {
      const firstPart = val.split(",")[0];
      const pct = Number.parseFloat(firstPart);
      if (Number.isFinite(pct)) {
        meta.position = Math.max(0, Math.min(100, pct));
      }
    } else if (key === "size") {
      const pct = Number.parseFloat(val);
      if (Number.isFinite(pct)) {
        meta.size = Math.max(10, Math.min(100, pct));
      }
    } else if (key === "align") {
      const lower = val.toLowerCase();
      if (lower === "start" || lower === "left") meta.align = "left";
      else if (lower === "end" || lower === "right") meta.align = "right";
      else if (lower === "center" || lower === "middle") meta.align = "center";
    }
  }
  return meta;
}

interface ActiveStyleState {
  italic: number;
  bold: number;
  underline: number;
  colors: string[];
  classes: string[][];
  voices: string[];
}

function resolveColorFromClasses(
  classLists: string[][],
  styleMap: Map<string, VttClassStyle>
): { color?: string; bold?: boolean; italic?: boolean; underline?: boolean; flatClasses?: string[] } {
  let color: string | undefined;
  let bold = false;
  let italic = false;
  let underline = false;
  const flat: string[] = [];
  for (const list of classLists) {
    for (const rawCls of list) {
      const cls = rawCls.toLowerCase();
      if (!cls) continue;
      flat.push(cls);
      const fromStyle = styleMap.get(cls);
      if (fromStyle) {
        if (fromStyle.color) color = fromStyle.color;
        if (fromStyle.bold) bold = true;
        if (fromStyle.italic) italic = true;
        if (fromStyle.underline) underline = true;
      } else if (VTT_COLOR_MAP[cls]) {
        color = VTT_COLOR_MAP[cls];
      }
    }
  }
  return {
    color,
    bold: bold || undefined,
    italic: italic || undefined,
    underline: underline || undefined,
    flatClasses: flat.length ? flat : undefined,
  };
}

function buildSegment(
  text: string,
  state: ActiveStyleState,
  styleMap: Map<string, VttClassStyle>,
  ruby?: string
): SubtitleSegment {
  const fromClasses = resolveColorFromClasses(state.classes, styleMap);
  const seg: SubtitleSegment = { text };
  if (state.italic > 0 || fromClasses.italic) seg.italic = true;
  if (state.bold > 0 || fromClasses.bold) seg.bold = true;
  if (state.underline > 0 || fromClasses.underline) seg.underline = true;
  const resolvedColor =
    state.colors.length > 0 ? state.colors[state.colors.length - 1] : fromClasses.color;
  if (resolvedColor) seg.color = resolvedColor;
  if (fromClasses.flatClasses) seg.classes = fromClasses.flatClasses;
  if (state.voices.length > 0) seg.voice = state.voices[state.voices.length - 1];
  if (ruby) seg.ruby = ruby;
  return seg;
}

function sameSegmentStyle(a: SubtitleSegment, b: SubtitleSegment): boolean {
  if (a.ruby || b.ruby) return false;
  if (Boolean(a.italic) !== Boolean(b.italic)) return false;
  if (Boolean(a.bold) !== Boolean(b.bold)) return false;
  if (Boolean(a.underline) !== Boolean(b.underline)) return false;
  if (a.color !== b.color) return false;
  if (a.voice !== b.voice) return false;
  const ac = a.classes ? a.classes.join(".") : "";
  const bc = b.classes ? b.classes.join(".") : "";
  return ac === bc;
}

/**
 * Parse a single cue line into safe plain-text segments, preserving
 * `<b>`/`<strong>`, `<i>`/`<em>`, `<u>`, `<c.class>`, `<v>`, and `<ruby>`/`<rt>`
 * without ever emitting raw HTML. Unknown tags (including `<script>`) are stripped.
 */
export function parseCueLineSegments(
  raw: string,
  styleMap: Map<string, VttClassStyle> = new Map()
): SubtitleSegment[] {
  const withoutAss = raw.replace(/\{\\[^}]*\}/g, "");
  const tokens = withoutAss.split(/(<[^>]+>)/g);

  const state: ActiveStyleState = {
    italic: 0,
    bold: 0,
    underline: 0,
    colors: [],
    classes: [],
    voices: [],
  };
  const segments: SubtitleSegment[] = [];

  let inRuby = false;
  let inRt = false;
  let inRp = false;
  let rubyBase = "";
  let rubyRt = "";

  const pushSegment = (seg: SubtitleSegment) => {
    if (!seg.text) return;
    const prev = segments[segments.length - 1];
    if (prev && sameSegmentStyle(prev, seg)) {
      prev.text += seg.text;
    } else {
      segments.push(seg);
    }
  };

  const flushRubyPair = () => {
    const base = rubyBase;
    const rt = rubyRt.trim();
    rubyBase = "";
    rubyRt = "";
    if (!base) return;
    pushSegment(buildSegment(base, state, styleMap, rt || undefined));
  };

  for (const token of tokens) {
    if (!token) continue;

    if (token.startsWith("<") && token.endsWith(">")) {
      const inner = token.slice(1, -1).trim();
      if (!inner) continue;

      if (/^(?:i|em)(?:\s|$)/i.test(inner)) {
        state.italic += 1;
        continue;
      }
      if (/^\/(?:i|em)$/i.test(inner)) {
        state.italic = Math.max(0, state.italic - 1);
        continue;
      }
      if (/^(?:b|strong)(?:\s|$)/i.test(inner)) {
        state.bold += 1;
        continue;
      }
      if (/^\/(?:b|strong)$/i.test(inner)) {
        state.bold = Math.max(0, state.bold - 1);
        continue;
      }
      if (/^u(?:\s|$)/i.test(inner)) {
        state.underline += 1;
        continue;
      }
      if (/^\/u$/i.test(inner)) {
        state.underline = Math.max(0, state.underline - 1);
        continue;
      }
      if (/^c(?:\.|$)/i.test(inner)) {
        const classTokens = inner
          .slice(1)
          .split(".")
          .map((c) => c.trim())
          .filter(Boolean);
        state.classes.push(classTokens);
        continue;
      }
      if (/^\/c$/i.test(inner)) {
        state.classes.pop();
        continue;
      }
      if (/^v(?:\.|[\s]|$)/i.test(inner)) {
        // `<v.class Speaker Name>` or `<v Speaker>`
        const spaceIdx = inner.search(/\s/);
        const voiceName = spaceIdx >= 0 ? inner.slice(spaceIdx + 1).trim() : "";
        if (voiceName) state.voices.push(voiceName);
        else state.voices.push("");
        continue;
      }
      if (/^\/v$/i.test(inner)) {
        state.voices.pop();
        continue;
      }
      if (/^ruby(?:\s|$)/i.test(inner)) {
        if (inRuby) flushRubyPair();
        inRuby = true;
        inRt = false;
        inRp = false;
        continue;
      }
      if (/^\/ruby$/i.test(inner)) {
        flushRubyPair();
        inRuby = false;
        inRt = false;
        inRp = false;
        continue;
      }
      if (/^rt(?:\s|$)/i.test(inner)) {
        if (inRuby) inRt = true;
        continue;
      }
      if (/^\/rt$/i.test(inner)) {
        if (inRuby) {
          inRt = false;
          flushRubyPair();
        }
        continue;
      }
      if (/^rp(?:\s|$)/i.test(inner)) {
        if (inRuby) inRp = true;
        continue;
      }
      if (/^\/rp$/i.test(inner)) {
        if (inRuby) inRp = false;
        continue;
      }
      // Strip all unknown tags (including `<script>`, `<img>`, `<font>`, timestamps, etc.)
      continue;
    }

    const decoded = decodeEntities(token);
    if (!decoded) continue;

    if (inRuby) {
      if (inRp) continue;
      if (inRt) {
        rubyRt += decoded;
      } else {
        rubyBase += decoded;
      }
      continue;
    }

    pushSegment(buildSegment(decoded, state, styleMap));
  }

  if (inRuby) flushRubyPair();

  // Trim outer whitespace cleanly without erasing spaces between inline segments
  if (segments.length) {
    segments[0] = { ...segments[0], text: segments[0].text.replace(/^\s+/, "") };
    const last = segments.length - 1;
    segments[last] = { ...segments[last], text: segments[last].text.replace(/\s+$/, "") };
  }
  return segments.filter((s) => s.text.length > 0);
}

/**
 * Parse a WebVTT (or SRT) file into safe structured timed cues for Otaku's
 * custom Subtitle Studio renderer.
 */
export function parseVttCues(text: string): VttCue[] {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = normalized.split(/\n(?:[ \t]*\n)+/);
  const cues: VttCue[] = [];
  const styles = new Map<string, VttClassStyle>();
  const regions = new Map<string, VttRegionDef>();

  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trimEnd());
    if (!lines.length) continue;
    const head = lines[0].trim();
    if (!head || head.startsWith("WEBVTT") || head.startsWith("NOTE")) {
      continue;
    }
    if (head.startsWith("STYLE")) {
      parseStyleBlock(lines, styles);
      continue;
    }
    if (head.startsWith("REGION")) {
      parseRegionBlock(lines, regions);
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

    const rawBodyLines = lines.slice(timingIndex + 1);
    const meta = parseCueSettings(match[9] ?? "", regions);

    // Detect legacy ASS alignment hint (`{\an8}` etc.) when no explicit VTT `line:` was given
    if (!meta.band) {
      const rawJoined = rawBodyLines.join("\n");
      const anMatch = /\{\\an([1-9])\}/.exec(rawJoined);
      if (anMatch) {
        const an = Number(anMatch[1]);
        if (an >= 7) meta.band = "top";
        else if (an >= 4) meta.band = "middle";
      }
    }

    const parsedLines = rawBodyLines
      .map((line) => parseCueLineSegments(line, styles))
      .filter((segs) => segs.length > 0);

    const body = parsedLines.map((segs) => segs.map((s) => s.text).join("")).join("\n");
    if (!body) continue;

    const cue: VttCue = { start, end, text: body, lines: parsedLines };
    if (meta.band) cue.band = meta.band;
    if (meta.line !== undefined) cue.line = meta.line;
    if (meta.position !== undefined) cue.position = meta.position;
    if (meta.align) cue.align = meta.align;
    if (meta.size !== undefined) cue.size = meta.size;
    if (meta.region) cue.region = meta.region;
    cues.push(cue);
  }

  cues.sort((a, b) => a.start - b.start);
  return cues;
}

const prefixMaxEndCache = new WeakMap<readonly VttCue[], Float64Array>();

function getPrefixMaxEnd(cues: readonly VttCue[]): Float64Array {
  const cached = prefixMaxEndCache.get(cues);
  if (cached && cached.length === cues.length) return cached;
  const maxEnds = new Float64Array(cues.length);
  let runningMax = -Infinity;
  for (let i = 0; i < cues.length; i += 1) {
    if (cues[i].end > runningMax) runningMax = cues[i].end;
    maxEnds[i] = runningMax;
  }
  prefixMaxEndCache.set(cues, maxEnds);
  return maxEnds;
}

/** Return active subtitle cue objects (including safe italic segments) at a timestamp. */
export function activeCueObjectsAt(cues: VttCue[], timeSeconds: number): VttCue[] {
  if (!cues.length || !Number.isFinite(timeSeconds)) return [];

  // Upper bound: first index where cue.start > timeSeconds
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].start <= timeSeconds) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const right = lo;
  if (right === 0) return [];

  // Lower bound on monotonic prefixMaxEnd: first index where max(cues[0..i].end) >= timeSeconds
  const prefixMaxEnd = getPrefixMaxEnd(cues);
  lo = 0;
  hi = right;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefixMaxEnd[mid] < timeSeconds) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const active: VttCue[] = [];
  for (let i = lo; i < right; i += 1) {
    const cue = cues[i];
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
    const match = line.match(FLEX_TIMING);
    if (match) {
      const start = toSeconds(match[1], match[2], match[3], match[4]) - offset;
      const end = toSeconds(match[5], match[6], match[7], match[8]) - offset;
      if (end <= 0) {
        skipping = true;
        continue;
      }
      skipping = false;
      out.push(`${stamp(start)} --> ${stamp(end)}${match[9] ?? ""}`);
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

function escapeVttText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatCueBodyForVtt(cue: VttCue): string {
  if (cue.lines && cue.lines.length > 0) {
    return cue.lines
      .map((lineSegs) =>
        lineSegs
          .map((seg) => {
            const escaped = escapeVttText(seg.text);
            return seg.italic ? `<i>${escaped}</i>` : escaped;
          })
          .join("")
      )
      .filter((line) => line.length > 0)
      .join("\n");
  }
  return escapeVttText(cue.text);
}

/**
 * Serialize parsed `VttCue[]` (remote WebVTT or local uploaded `.vtt`/`.srt`)
 * into a valid WebVTT document shifted by `offsetSeconds`.
 *
 * Uses the same offset sign as `PlayerSubtitleOverlay` (`currentTime + offset`
 * selects cues), so a cue at `[start, end]` renders in native `<track>` at
 * `[start - offset, end - offset]`.
 */
export function serializeCuesToVtt(cues: readonly VttCue[], offsetSeconds = 0): string {
  const delta = Number.isFinite(offsetSeconds) ? offsetSeconds : 0;
  const blocks: string[] = ["WEBVTT"];

  for (const cue of cues) {
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end)) continue;
    const shiftedStart = cue.start - delta;
    const shiftedEnd = cue.end - delta;
    if (shiftedEnd <= 0 || shiftedEnd <= shiftedStart) continue;
    const start = Math.max(0, shiftedStart);
    if (shiftedEnd <= start) continue;
    const body = formatCueBodyForVtt(cue).trim();
    if (!body) continue;
    blocks.push(`${stamp(start)} --> ${stamp(shiftedEnd)}\n${body}`);
  }

  return `${blocks.join("\n\n")}\n`;
}
