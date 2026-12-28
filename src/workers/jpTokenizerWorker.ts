// ─────────────────────────────────────────────────────────────
//  Off-Main-Thread Japanese TinySegmenter Web Worker
//
//  Segments Japanese subtitle lines into tokens using a compact
//  TinySegmenter character-class + contextual boundary model so
//  on-stage clickable <ruby> subtitles never block the UI thread.
// ─────────────────────────────────────────────────────────────

export interface TokenizerWorkerRequest {
  id: number;
  text: string;
}

export interface TokenizerWorkerResponse {
  id: number;
  segments: string[];
}

function classifyChar(ch: string): string {
  const code = ch.charCodeAt(0);
  if (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    code === 0x3005
  ) {
    return "H"; // Kanji (Han)
  }
  if (code >= 0x3040 && code <= 0x309f) return "I"; // Hiragana
  if ((code >= 0x30a0 && code <= 0x30ff) || code === 0x30fc) return "K"; // Katakana
  if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) return "A"; // Latin
  if (code >= 0x30 && code <= 0x39) return "N"; // Digit
  if (/\s/.test(ch)) return "S"; // Whitespace
  return "O"; // Punctuation / Other
}

const PARTICLE_CHARS = new Set([
  "は", "が", "を", "に", "で", "と", "へ", "も", "の", "や", "ね", "よ", "か", "ぞ", "ぜ", "な", "わ", "さ",
]);

/**
 * Compact TinySegmenter-inspired contextual boundary scorer.
 * Decides whether a word boundary exists between index `i - 1` and `i`.
 */
export function segmentTinyInWorker(text: string): string[] {
  if (!text) return [];
  const chars = Array.from(text);
  const types = chars.map(classifyChar);
  const segments: string[] = [];
  let current = chars[0];

  for (let i = 1; i < chars.length; i += 1) {
    const prevType = types[i - 1];
    const currType = types[i];
    const prevCh = chars[i - 1];
    const currCh = chars[i];

    let score = 0;
    if (prevType === "S" || currType === "S" || prevType === "O" || currType === "O") {
      score += 100;
    } else if (prevType !== currType) {
      // Allow kanji + short okurigana when next hiragana is not a particle
      if (prevType === "H" && currType === "I" && !PARTICLE_CHARS.has(currCh)) {
        score -= 15;
      } else {
        score += 45;
      }
    } else if (prevType === "I" && currType === "I") {
      if (PARTICLE_CHARS.has(prevCh) || PARTICLE_CHARS.has(currCh)) {
        score += 30;
      } else {
        score -= 20;
      }
    } else {
      score -= 30;
    }

    if (score > 0) {
      segments.push(current);
      current = currCh;
    } else {
      current += currCh;
    }
  }

  if (current) segments.push(current);
  return segments;
}

interface WorkerScopeLike {
  onmessage: ((ev: MessageEvent<TokenizerWorkerRequest>) => void) | null;
  postMessage: (msg: TokenizerWorkerResponse) => void;
}

if (typeof self !== "undefined" && typeof (self as unknown as WorkerScopeLike).postMessage === "function") {
  const scope = self as unknown as WorkerScopeLike;
  scope.onmessage = (event: MessageEvent<TokenizerWorkerRequest>) => {
    const req = event.data;
    if (!req || typeof req.id !== "number") return;
    const segments = segmentTinyInWorker(typeof req.text === "string" ? req.text : "");
    scope.postMessage({ id: req.id, segments });
  };
}
