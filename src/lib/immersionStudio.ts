// ─────────────────────────────────────────────────────────────
//  Wave 2B Track 3 — Immersion Studio Core Library
//
//  Self-contained, zero-dependency (beyond existing project utilities)
//  language-learning engine for anime playback:
//   1. Dual-subtitle alignment with O(log n) playback-time lookup.
//   2. Lightweight client-side Japanese tokenizer + offline anime
//      mini-dictionary + optional Jisho API fallback with bounded LRU/TTL cache.
//   3. 1-click Anki export: AnkiConnect JSON-RPC, AnkiDroid intent URL,
//      .apkg-ready JSON, and strict RFC-4180 CSV.
//   4. Subtitle-aware Smart Speed controller (normal speed during dialogue
//      with lead-in/lead-out padding, configurable boost in silent gaps > 2.5s).
//
//  Chrome 64+ WebView compatible: no Array.prototype.at(-1), no direct
//  `new AbortController()`, no unsupported runtime APIs.
// ─────────────────────────────────────────────────────────────

import { BoundedTtlCache } from "@/lib/boundedCache";
import { createAbortController } from "@/lib/browserCompat";
import { audioPipelineManager } from "@/lib/audioPipelineManager";
import type { VttCue } from "@/lib/subtitles";

// ═════════════════════════════════════════════════════════════
//  1. Dual-Subtitle Alignment & O(log n) Lookup
// ═════════════════════════════════════════════════════════════

export type SubtitleAlignmentMatchType = "overlap" | "nearest" | "none";

export interface DualSubtitleAlignOptions {
  /**
   * Extra tolerance in seconds when testing overlap between primary and
   * secondary cues (default: 0.25s). Helps align tracks with slight timing drift.
   */
  overlapToleranceSec?: number;
  /**
   * Maximum gap in seconds for nearest-cue fallback when no cue overlaps
   * (default: 1.5s). Set to 0 to disable nearest-cue fallback.
   */
  nearestFallbackMaxGapSec?: number;
  /**
   * When multiple secondary cues overlap, prefer the one with the largest
   * overlap duration (default: true).
   */
  preferMaxOverlap?: boolean;
}

export interface AlignedSubtitlePair {
  index: number;
  start: number;
  end: number;
  primary: VttCue;
  secondary: VttCue | null;
  secondaryMatches: VttCue[];
  overlapSeconds: number;
  matchType: SubtitleAlignmentMatchType;
}

const DEFAULT_OVERLAP_TOLERANCE_SEC = 0.25;
const DEFAULT_NEAREST_FALLBACK_MAX_GAP_SEC = 1.5;

function sanitizeSortedCues(cues: readonly VttCue[]): VttCue[] {
  const valid: VttCue[] = [];
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    if (!cue) continue;
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end)) continue;
    if (cue.end <= cue.start) continue;
    valid.push(cue);
  }
  valid.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
  return valid;
}

function intervalOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  const start = Math.max(aStart, bStart);
  const end = Math.min(aEnd, bEnd);
  return Math.max(0, end - start);
}

function intervalGap(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  if (aEnd < bStart) return bStart - aEnd;
  if (bEnd < aStart) return aStart - bEnd;
  return 0;
}

/**
 * Align primary and secondary subtitle cues by timestamp overlap.
 * Supports configurable overlap tolerance, multi-cue overlap ranking, and
 * nearest-cue fallback when tracks have drift.
 */
export function alignDualSubtitles(
  primaryCues: readonly VttCue[],
  secondaryCues: readonly VttCue[],
  options: DualSubtitleAlignOptions = {}
): AlignedSubtitlePair[] {
  const primary = sanitizeSortedCues(primaryCues);
  const secondary = sanitizeSortedCues(secondaryCues);

  if (primary.length === 0) return [];

  const tolerance = Math.max(
    0,
    Number.isFinite(options.overlapToleranceSec)
      ? (options.overlapToleranceSec as number)
      : DEFAULT_OVERLAP_TOLERANCE_SEC
  );
  const nearestMaxGap = Math.max(
    0,
    Number.isFinite(options.nearestFallbackMaxGapSec)
      ? (options.nearestFallbackMaxGapSec as number)
      : DEFAULT_NEAREST_FALLBACK_MAX_GAP_SEC
  );
  const preferMaxOverlap = options.preferMaxOverlap !== false;

  const result: AlignedSubtitlePair[] = [];

  // Two-pointer sweep keeps alignment near O(n + m) for typical subtitle tracks.
  let secWindowStart = 0;

  for (let i = 0; i < primary.length; i += 1) {
    const p = primary[i];
    const searchWindowLimit = Math.max(tolerance, nearestMaxGap);

    while (
      secWindowStart < secondary.length &&
      secondary[secWindowStart].end < p.start - searchWindowLimit
    ) {
      secWindowStart += 1;
    }

    const overlapping: Array<{ cue: VttCue; overlap: number; rawOverlap: number; midDiff: number }> = [];
    let nearestCue: VttCue | null = null;
    let nearestGap = Infinity;
    const pMid = (p.start + p.end) / 2;

    for (let j = secWindowStart; j < secondary.length; j += 1) {
      const s = secondary[j];
      if (s.start > p.end + searchWindowLimit) break;

      const rawOverlap = intervalOverlap(p.start, p.end, s.start, s.end);
      const tolerantOverlap = intervalOverlap(
        p.start - tolerance,
        p.end + tolerance,
        s.start,
        s.end
      );
      const sMid = (s.start + s.end) / 2;
      const midDiff = Math.abs(pMid - sMid);

      if (rawOverlap > 0 || (tolerance > 0 && tolerantOverlap > 0)) {
        overlapping.push({
          cue: s,
          overlap: rawOverlap > 0 ? rawOverlap : tolerantOverlap,
          rawOverlap,
          midDiff,
        });
      } else if (nearestMaxGap > 0) {
        const gap = intervalGap(p.start, p.end, s.start, s.end);
        if (gap <= nearestMaxGap && gap < nearestGap) {
          nearestGap = gap;
          nearestCue = s;
        }
      }
    }

    if (overlapping.length > 0) {
      overlapping.sort((a, b) => {
        if (preferMaxOverlap) {
          if (b.rawOverlap !== a.rawOverlap) return b.rawOverlap - a.rawOverlap;
          if (b.overlap !== a.overlap) return b.overlap - a.overlap;
        }
        if (a.midDiff !== b.midDiff) return a.midDiff - b.midDiff;
        return a.cue.start - b.cue.start;
      });
      const best = overlapping[0];
      result.push({
        index: i,
        start: p.start,
        end: p.end,
        primary: p,
        secondary: best.cue,
        secondaryMatches: overlapping.map((item) => item.cue),
        overlapSeconds: Number(best.rawOverlap.toFixed(4)),
        matchType: "overlap",
      });
    } else if (nearestCue) {
      result.push({
        index: i,
        start: p.start,
        end: p.end,
        primary: p,
        secondary: nearestCue,
        secondaryMatches: [nearestCue],
        overlapSeconds: 0,
        matchType: "nearest",
      });
    } else {
      result.push({
        index: i,
        start: p.start,
        end: p.end,
        primary: p,
        secondary: null,
        secondaryMatches: [],
        overlapSeconds: 0,
        matchType: "none",
      });
    }
  }

  return result;
}

const alignedPrefixMaxEndCache = new WeakMap<readonly AlignedSubtitlePair[], Float64Array>();

function getAlignedPrefixMaxEnd(pairs: readonly AlignedSubtitlePair[]): Float64Array {
  const cached = alignedPrefixMaxEndCache.get(pairs);
  if (cached && cached.length === pairs.length) return cached;
  const maxEnds = new Float64Array(pairs.length);
  let runningMax = -Infinity;
  for (let i = 0; i < pairs.length; i += 1) {
    if (pairs[i].end > runningMax) runningMax = pairs[i].end;
    maxEnds[i] = runningMax;
  }
  alignedPrefixMaxEndCache.set(pairs, maxEnds);
  return maxEnds;
}

/**
 * O(log n) binary-search lookup for all active aligned subtitle pairs at `timeSeconds`.
 */
export function findActiveAlignedCuesAt(
  alignedPairs: readonly AlignedSubtitlePair[],
  timeSeconds: number
): AlignedSubtitlePair[] {
  if (!alignedPairs.length || !Number.isFinite(timeSeconds)) return [];

  // Upper bound: first index where pair.start > timeSeconds
  let lo = 0;
  let hi = alignedPairs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (alignedPairs[mid].start <= timeSeconds) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const right = lo;
  if (right === 0) return [];

  // Lower bound on monotonic prefixMaxEnd: first index where max(pairs[0..i].end) >= timeSeconds
  const prefixMaxEnd = getAlignedPrefixMaxEnd(alignedPairs);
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

  const active: AlignedSubtitlePair[] = [];
  for (let i = lo; i < right; i += 1) {
    const pair = alignedPairs[i];
    if (pair.end >= timeSeconds) {
      active.push(pair);
    }
  }
  return active;
}

/**
 * O(log n) lookup returning the primary active aligned subtitle pair at `timeSeconds`,
 * or `null` when playback is in a silent gap.
 */
export function findAlignedCueAt(
  alignedPairs: readonly AlignedSubtitlePair[],
  timeSeconds: number
): AlignedSubtitlePair | null {
  const active = findActiveAlignedCuesAt(alignedPairs, timeSeconds);
  return active.length > 0 ? active[0] : null;
}

// ═════════════════════════════════════════════════════════════
//  2. Japanese Tokenizer & Offline + Jisho Dictionary Lookup
// ═════════════════════════════════════════════════════════════

export type JapaneseTokenKind =
  | "kanji"
  | "hiragana"
  | "katakana"
  | "particle"
  | "latin"
  | "punctuation"
  | "whitespace";

export interface JapaneseToken {
  surface: string;
  kind: JapaneseTokenKind;
  start: number;
  end: number;
  mineable: boolean;
  reading?: string;
  lemma?: string;
}

export interface DictionaryEntry {
  word: string;
  reading: string;
  meanings: string[];
  partOfSpeech: string[];
  source: "offline" | "jisho";
  jlpt?: string;
  common?: boolean;
}

export interface DictionaryLookupOptions {
  /** Custom cache instance; defaults to module-level bounded LRU/TTL cache. */
  cache?: BoundedTtlCache<string, DictionaryEntry | null>;
  /** Enable Jisho API fallback when offline dictionary has no match (default: false). */
  useJishoFallback?: boolean;
  /** Custom Jisho search endpoint (default: https://jisho.org/api/v1/search/words). */
  jishoEndpoint?: string;
  /** Custom fetch implementation for tests or proxy routing. */
  fetchImpl?: typeof fetch;
  /** Network timeout in ms for Jisho requests (default: 4000ms). */
  timeoutMs?: number;
  /** Clock override for deterministic TTL tests. */
  now?: number;
}

export const DEFAULT_JISHO_ENDPOINT = "https://jisho.org/api/v1/search/words";
export const PROXY_JISHO_ENDPOINT = "/api/dict/jisho";
const DEFAULT_DICT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_DICT_CACHE_TTL_MS = 15 * 60 * 1000;

interface OfflineDictSeed {
  word: string;
  reading: string;
  meanings: string[];
  pos: string[];
  jlpt?: string;
}

const OFFLINE_DICT_SEEDS: readonly OfflineDictSeed[] = [
  // Common anime expressions & greetings
  { word: "大丈夫", reading: "だいじょうぶ", meanings: ["all right", "okay", "safe"], pos: ["na-adjective", "noun"], jlpt: "N5" },
  { word: "ありがとう", reading: "ありがとう", meanings: ["thank you"], pos: ["expression"], jlpt: "N5" },
  { word: "すみません", reading: "すみません", meanings: ["excuse me", "I'm sorry"], pos: ["expression"], jlpt: "N5" },
  { word: "ごめん", reading: "ごめん", meanings: ["sorry", "forgive me"], pos: ["expression"], jlpt: "N5" },
  { word: "お願い", reading: "おねがい", meanings: ["please", "request", "favor"], pos: ["noun", "expression"], jlpt: "N5" },
  { word: "おはよう", reading: "おはよう", meanings: ["good morning"], pos: ["expression"], jlpt: "N5" },
  { word: "さよなら", reading: "さよなら", meanings: ["goodbye", "farewell"], pos: ["expression"], jlpt: "N5" },
  { word: "ただいま", reading: "ただいま", meanings: ["I'm home", "I'm back"], pos: ["expression"], jlpt: "N5" },
  { word: "おかえり", reading: "おかえり", meanings: ["welcome home"], pos: ["expression"], jlpt: "N5" },
  { word: "本当", reading: "ほんとう", meanings: ["truth", "reality", "really"], pos: ["noun", "na-adjective"], jlpt: "N5" },
  { word: "絶対", reading: "ぜったい", meanings: ["absolutely", "definitely", "unconditional"], pos: ["noun", "adverb"], jlpt: "N3" },
  { word: "もちろん", reading: "もちろん", meanings: ["of course", "certainly"], pos: ["adverb"], jlpt: "N4" },
  { word: "やはり", reading: "やはり", meanings: ["as expected", "after all"], pos: ["adverb"], jlpt: "N4" },
  { word: "やっぱり", reading: "やっぱり", meanings: ["as expected", "after all", "still"], pos: ["adverb"], jlpt: "N4" },
  { word: "まさか", reading: "まさか", meanings: ["no way", "by no means", "impossible"], pos: ["adverb"], jlpt: "N3" },
  { word: "かもしれない", reading: "かもしれない", meanings: ["might", "perhaps", "maybe"], pos: ["expression"], jlpt: "N4" },

  // Core anime nouns (action, fantasy, slice-of-life, drama)
  { word: "世界", reading: "せかい", meanings: ["the world", "society", "universe"], pos: ["noun"], jlpt: "N4" },
  { word: "仲間", reading: "なかま", meanings: ["companion", "comrade", "ally", "friend"], pos: ["noun"], jlpt: "N3" },
  { word: "友達", reading: "ともだち", meanings: ["friend", "companion"], pos: ["noun"], jlpt: "N5" },
  { word: "約束", reading: "やくそく", meanings: ["promise", "agreement", "appointment"], pos: ["noun", "suru-verb"], jlpt: "N4" },
  { word: "魔法", reading: "まほう", meanings: ["magic", "witchcraft", "sorcery"], pos: ["noun"], jlpt: "N3" },
  { word: "能力", reading: "のうりょく", meanings: ["ability", "capability", "power"], pos: ["noun"], jlpt: "N3" },
  { word: "力", reading: "ちから", meanings: ["power", "strength", "force", "ability"], pos: ["noun"], jlpt: "N4" },
  { word: "心", reading: "こころ", meanings: ["heart", "mind", "spirit"], pos: ["noun"], jlpt: "N4" },
  { word: "夢", reading: "ゆめ", meanings: ["dream", "vision", "ambition"], pos: ["noun"], jlpt: "N4" },
  { word: "未来", reading: "みらい", meanings: ["future", "time to come"], pos: ["noun"], jlpt: "N3" },
  { word: "過去", reading: "かこ", meanings: ["the past", "bygone days"], pos: ["noun"], jlpt: "N3" },
  { word: "運命", reading: "うんめい", meanings: ["fate", "destiny"], pos: ["noun"], jlpt: "N3" },
  { word: "秘密", reading: "ひみつ", meanings: ["secret", "mystery"], pos: ["noun", "na-adjective"], jlpt: "N3" },
  { word: "真実", reading: "しんじつ", meanings: ["truth", "reality"], pos: ["noun"], jlpt: "N3" },
  { word: "希望", reading: "きぼう", meanings: ["hope", "wish", "aspiration"], pos: ["noun", "suru-verb"], jlpt: "N3" },
  { word: "絶望", reading: "ぜつぼう", meanings: ["despair", "hopelessness"], pos: ["noun", "suru-verb"], jlpt: "N2" },
  { word: "勇気", reading: "ゆうき", meanings: ["courage", "bravery", "valor"], pos: ["noun"], jlpt: "N3" },
  { word: "覚悟", reading: "かくご", meanings: ["resolve", "determination", "readiness"], pos: ["noun", "suru-verb"], jlpt: "N2" },
  { word: "勝利", reading: "しょうり", meanings: ["victory", "triumph", "win"], pos: ["noun", "suru-verb"], jlpt: "N3" },
  { word: "戦い", reading: "たたかい", meanings: ["battle", "fight", "struggle"], pos: ["noun"], jlpt: "N3" },
  { word: "剣", reading: "けん", meanings: ["sword", "blade"], pos: ["noun"], jlpt: "N2" },
  { word: "敵", reading: "てき", meanings: ["enemy", "opponent", "rival"], pos: ["noun"], jlpt: "N3" },
  { word: "味方", reading: "みかた", meanings: ["ally", "friend", "supporter"], pos: ["noun"], jlpt: "N3" },
  { word: "家族", reading: "かぞく", meanings: ["family"], pos: ["noun"], jlpt: "N5" },
  { word: "学校", reading: "がっこう", meanings: ["school"], pos: ["noun"], jlpt: "N5" },
  { word: "先生", reading: "せんせい", meanings: ["teacher", "master", "doctor"], pos: ["noun"], jlpt: "N5" },
  { word: "先輩", reading: "せんぱい", meanings: ["senior", "upperclassman"], pos: ["noun"], jlpt: "N4" },
  { word: "時間", reading: "じかん", meanings: ["time", "hour"], pos: ["noun"], jlpt: "N5" },
  { word: "場所", reading: "ばしょ", meanings: ["place", "location", "spot"], pos: ["noun"], jlpt: "N4" },
  { word: "言葉", reading: "ことば", meanings: ["word", "language", "speech"], pos: ["noun"], jlpt: "N5" },
  { word: "名前", reading: "なまえ", meanings: ["name"], pos: ["noun"], jlpt: "N5" },
  { word: "理由", reading: "りゆう", meanings: ["reason", "motive", "cause"], pos: ["noun"], jlpt: "N4" },
  { word: "問題", reading: "もんだい", meanings: ["problem", "question", "issue"], pos: ["noun"], jlpt: "N5" },
  { word: "意味", reading: "いみ", meanings: ["meaning", "significance"], pos: ["noun"], jlpt: "N5" },
  { word: "記憶", reading: "きおく", meanings: ["memory", "recollection"], pos: ["noun", "suru-verb"], jlpt: "N3" },
  { word: "命", reading: "いのち", meanings: ["life", "destiny"], pos: ["noun"], jlpt: "N3" },
  { word: "魂", reading: "たましい", meanings: ["soul", "spirit"], pos: ["noun"], jlpt: "N2" },
  { word: "光", reading: "ひかり", meanings: ["light", "ray", "beam"], pos: ["noun"], jlpt: "N4" },
  { word: "闇", reading: "やみ", meanings: ["darkness", "the dark"], pos: ["noun"], jlpt: "N2" },
  { word: "空", reading: "そら", meanings: ["sky", "the heavens"], pos: ["noun"], jlpt: "N5" },
  { word: "雨", reading: "あめ", meanings: ["rain"], pos: ["noun"], jlpt: "N5" },
  { word: "今日", reading: "きょう", meanings: ["today", "this day"], pos: ["noun"], jlpt: "N5" },
  { word: "明日", reading: "あした", meanings: ["tomorrow"], pos: ["noun"], jlpt: "N5" },
  { word: "私", reading: "わたし", meanings: ["I", "me"], pos: ["pronoun"], jlpt: "N5" },
  { word: "俺", reading: "おれ", meanings: ["I", "me (masculine)"], pos: ["pronoun"], jlpt: "N3" },
  { word: "僕", reading: "ぼく", meanings: ["I", "me (humble/masculine)"], pos: ["pronoun"], jlpt: "N4" },
  { word: "君", reading: "きみ", meanings: ["you (informal)"], pos: ["pronoun"], jlpt: "N4" },
  { word: "お前", reading: "おまえ", meanings: ["you (casual/rough)"], pos: ["pronoun"], jlpt: "N3" },
  { word: "彼", reading: "かれ", meanings: ["he", "him"], pos: ["pronoun"], jlpt: "N4" },
  { word: "彼女", reading: "かのじょ", meanings: ["she", "her", "girlfriend"], pos: ["pronoun"], jlpt: "N4" },
  { word: "みんな", reading: "みんな", meanings: ["everyone", "all", "everything"], pos: ["noun", "pronoun"], jlpt: "N5" },
  { word: "誰", reading: "だれ", meanings: ["who"], pos: ["pronoun"], jlpt: "N5" },
  { word: "何", reading: "なに", meanings: ["what"], pos: ["pronoun"], jlpt: "N5" },

  // Common verbs & adjectives
  { word: "戦う", reading: "たたかう", meanings: ["to fight", "to battle", "to struggle"], pos: ["godan-verb"], jlpt: "N3" },
  { word: "守る", reading: "まもる", meanings: ["to protect", "to guard", "to keep (a promise)"], pos: ["godan-verb"], jlpt: "N3" },
  { word: "信じる", reading: "しんじる", meanings: ["to believe", "to trust"], pos: ["ichidan-verb"], jlpt: "N3" },
  { word: "助ける", reading: "たすける", meanings: ["to save", "to rescue", "to help"], pos: ["ichidan-verb"], jlpt: "N3" },
  { word: "逃げる", reading: "にげる", meanings: ["to run away", "to escape", "to flee"], pos: ["ichidan-verb"], jlpt: "N4" },
  { word: "走る", reading: "はしる", meanings: ["to run", "to dash"], pos: ["godan-verb"], jlpt: "N5" },
  { word: "見る", reading: "みる", meanings: ["to see", "to look", "to watch"], pos: ["ichidan-verb"], jlpt: "N5" },
  { word: "食べる", reading: "たべる", meanings: ["to eat"], pos: ["ichidan-verb"], jlpt: "N5" },
  { word: "行く", reading: "いく", meanings: ["to go"], pos: ["godan-verb"], jlpt: "N5" },
  { word: "来る", reading: "くる", meanings: ["to come"], pos: ["irregular-verb"], jlpt: "N5" },
  { word: "言う", reading: "いう", meanings: ["to say", "to tell"], pos: ["godan-verb"], jlpt: "N5" },
  { word: "思う", reading: "おもう", meanings: ["to think", "to feel"], pos: ["godan-verb"], jlpt: "N4" },
  { word: "知る", reading: "しる", meanings: ["to know", "to understand"], pos: ["godan-verb"], jlpt: "N5" },
  { word: "分かる", reading: "わかる", meanings: ["to understand", "to comprehend"], pos: ["godan-verb"], jlpt: "N5" },
  { word: "待つ", reading: "まつ", meanings: ["to wait"], pos: ["godan-verb"], jlpt: "N5" },
  { word: "強い", reading: "つよい", meanings: ["strong", "powerful", "mighty"], pos: ["i-adjective"], jlpt: "N5" },
  { word: "弱い", reading: "よわい", meanings: ["weak", "frail"], pos: ["i-adjective"], jlpt: "N5" },
  { word: "速い", reading: "はやい", meanings: ["fast", "quick", "swift"], pos: ["i-adjective"], jlpt: "N5" },
  { word: "怖い", reading: "こわい", meanings: ["scary", "frightening", "afraid"], pos: ["i-adjective"], jlpt: "N4" },
  { word: "嬉しい", reading: "うれしい", meanings: ["happy", "glad", "delighted"], pos: ["i-adjective"], jlpt: "N4" },
  { word: "悲しい", reading: "かなしい", meanings: ["sad", "sorrowful"], pos: ["i-adjective"], jlpt: "N4" },
  { word: "楽しい", reading: "たのしい", meanings: ["fun", "enjoyable"], pos: ["i-adjective"], jlpt: "N5" },
  { word: "大切", reading: "たいせつ", meanings: ["important", "precious", "valuable"], pos: ["na-adjective"], jlpt: "N5" },
  { word: "危険", reading: "きけん", meanings: ["danger", "peril", "risk"], pos: ["noun", "na-adjective"], jlpt: "N4" },
  { word: "ヒーロー", reading: "ヒーロー", meanings: ["hero"], pos: ["noun"], jlpt: "N4" },
  { word: "アニメ", reading: "アニメ", meanings: ["anime", "animation"], pos: ["noun"], jlpt: "N5" },
];

export const OFFLINE_JAPANESE_DICTIONARY: ReadonlyMap<string, DictionaryEntry> = (() => {
  const map = new Map<string, DictionaryEntry>();
  for (let i = 0; i < OFFLINE_DICT_SEEDS.length; i += 1) {
    const seed = OFFLINE_DICT_SEEDS[i];
    map.set(seed.word, {
      word: seed.word,
      reading: seed.reading,
      meanings: seed.meanings.slice(),
      partOfSpeech: seed.pos.slice(),
      source: "offline",
      jlpt: seed.jlpt,
      common: true,
    });
  }
  return map;
})();

const OFFLINE_READING_INDEX: ReadonlyMap<string, DictionaryEntry> = (() => {
  const map = new Map<string, DictionaryEntry>();
  for (const entry of OFFLINE_JAPANESE_DICTIONARY.values()) {
    if (!map.has(entry.reading)) {
      map.set(entry.reading, entry);
    }
  }
  return map;
})();

const MAX_DICT_WORD_LEN = 6;

const JAPANESE_PARTICLES = new Set<string>([
  "は",
  "が",
  "を",
  "に",
  "で",
  "と",
  "へ",
  "も",
  "の",
  "や",
  "ね",
  "よ",
  "か",
  "ぞ",
  "ぜ",
  "な",
  "わ",
  "さ",
  "から",
  "まで",
  "より",
  "だけ",
  "ほど",
  "って",
]);

function isKanji(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    code === 0x3005 // 々 iteration mark
  );
}

function isHiragana(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 0x3040 && code <= 0x309f;
}

function isKatakana(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 0x30a0 && code <= 0x30ff) || code === 0x30fc;
}

function isWhitespace(ch: string): boolean {
  return /\s/.test(ch);
}

function isLatinOrDigit(ch: string): boolean {
  return /[A-Za-z0-9]/.test(ch);
}

function isPunctuation(ch: string): boolean {
  return /[。、！？「」『』（）()【】・…—―〜～.,!?:;"'`\-/]/.test(ch);
}

/**
 * Lightweight client-side Japanese tokenizer.
 * Segments text into dictionary words (greedy longest-match), kanji+okurigana
 * units, katakana loanwords, hiragana particles, latin runs, and punctuation.
 */
export function tokenizeJapanese(text: string): JapaneseToken[] {
  if (!text) return [];

  const tokens: JapaneseToken[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // 1. Whitespace run
    if (isWhitespace(ch)) {
      const start = i;
      while (i < text.length && isWhitespace(text[i])) i += 1;
      tokens.push({
        surface: text.slice(start, i),
        kind: "whitespace",
        start,
        end: i,
        mineable: false,
      });
      continue;
    }

    // 2. Punctuation single char or repeated ellipsis/marks
    if (isPunctuation(ch)) {
      const start = i;
      i += 1;
      tokens.push({
        surface: text.slice(start, i),
        kind: "punctuation",
        start,
        end: i,
        mineable: false,
      });
      continue;
    }

    // 3. Greedy longest-match against offline dictionary (prioritizes known words/expressions)
    let matchedDict: DictionaryEntry | undefined;
    let matchedLen = 0;
    const maxLen = Math.min(MAX_DICT_WORD_LEN, text.length - i);
    for (let len = maxLen; len >= 2; len -= 1) {
      const candidate = text.slice(i, i + len);
      const entry = OFFLINE_JAPANESE_DICTIONARY.get(candidate);
      if (entry) {
        matchedDict = entry;
        matchedLen = len;
        break;
      }
    }
    if (matchedDict && matchedLen > 0) {
      const surface = text.slice(i, i + matchedLen);
      const firstChar = surface[0];
      const kind: JapaneseTokenKind = isKanji(firstChar)
        ? "kanji"
        : isKatakana(firstChar)
          ? "katakana"
          : "hiragana";
      tokens.push({
        surface,
        kind,
        start: i,
        end: i + matchedLen,
        mineable: true,
        reading: matchedDict.reading,
        lemma: matchedDict.word,
      });
      i += matchedLen;
      continue;
    }

    // 4. Katakana run (loanwords, sound effects, character names)
    if (isKatakana(ch)) {
      const start = i;
      while (i < text.length && isKatakana(text[i])) i += 1;
      const surface = text.slice(start, i);
      tokens.push({
        surface,
        kind: "katakana",
        start,
        end: i,
        mineable: true,
        reading: surface,
      });
      continue;
    }

    // 5. Kanji compound + optional short okurigana (avoiding swallowing particles)
    if (isKanji(ch)) {
      const start = i;
      while (i < text.length && isKanji(text[i])) i += 1;
      const kanjiPart = text.slice(start, i);

      // Attach trailing okurigana only if the kanji itself is not a standalone 1-char
      // dictionary noun followed by a particle (e.g. 力 + を, 心 + が, 命 + の).
      const singleKanjiEntry = OFFLINE_JAPANESE_DICTIONARY.get(kanjiPart);
      if (
        i < text.length &&
        isHiragana(text[i]) &&
        !JAPANESE_PARTICLES.has(text[i]) &&
        !(singleKanjiEntry && singleKanjiEntry.partOfSpeech.includes("noun"))
      ) {
        let okuriganaCount = 0;
        while (
          i < text.length &&
          isHiragana(text[i]) &&
          okuriganaCount < 3 &&
          !JAPANESE_PARTICLES.has(text[i])
        ) {
          i += 1;
          okuriganaCount += 1;
        }
      }

      const surface = text.slice(start, i);
      const dictEntry = OFFLINE_JAPANESE_DICTIONARY.get(surface) ?? singleKanjiEntry;
      tokens.push({
        surface,
        kind: "kanji",
        start,
        end: i,
        mineable: true,
        reading: dictEntry ? dictEntry.reading : undefined,
        lemma: dictEntry ? dictEntry.word : surface,
      });
      continue;
    }

    // 6. Latin / alphanumeric run
    if (isLatinOrDigit(ch)) {
      const start = i;
      while (i < text.length && isLatinOrDigit(text[i])) i += 1;
      tokens.push({
        surface: text.slice(start, i),
        kind: "latin",
        start,
        end: i,
        mineable: true,
      });
      continue;
    }

    // 7. Hiragana: check 2-char particles first, then 1-char particles, else hiragana word run
    if (isHiragana(ch)) {
      const twoChar = text.slice(i, i + 2);
      if (twoChar.length === 2 && JAPANESE_PARTICLES.has(twoChar)) {
        tokens.push({
          surface: twoChar,
          kind: "particle",
          start: i,
          end: i + 2,
          mineable: false,
          reading: twoChar,
        });
        i += 2;
        continue;
      }

      if (JAPANESE_PARTICLES.has(ch)) {
        tokens.push({
          surface: ch,
          kind: "particle",
          start: i,
          end: i + 1,
          mineable: false,
          reading: ch,
        });
        i += 1;
        continue;
      }

      const start = i;
      while (
        i < text.length &&
        isHiragana(text[i]) &&
        !(i > start && JAPANESE_PARTICLES.has(text[i])) &&
        !(i > start && i + 2 <= text.length && JAPANESE_PARTICLES.has(text.slice(i, i + 2)))
      ) {
        i += 1;
      }
      const surface = text.slice(start, i);
      const dictHit = OFFLINE_JAPANESE_DICTIONARY.get(surface) ?? OFFLINE_READING_INDEX.get(surface);
      tokens.push({
        surface,
        kind: "hiragana",
        start,
        end: i,
        mineable: surface.length >= 2 || Boolean(dictHit),
        reading: dictHit ? dictHit.reading : surface,
        lemma: dictHit ? dictHit.word : surface,
      });
      continue;
    }

    // 8. Fallback single character
    tokens.push({
      surface: ch,
      kind: "punctuation",
      start: i,
      end: i + 1,
      mineable: false,
    });
    i += 1;
  }

  return tokens;
}

/**
 * Create a bounded LRU/TTL cache suitable for dictionary lookups.
 */
export function createDictionaryCache(
  maxEntries = DEFAULT_DICT_CACHE_MAX_ENTRIES,
  ttlMs = DEFAULT_DICT_CACHE_TTL_MS
): BoundedTtlCache<string, DictionaryEntry | null> {
  return new BoundedTtlCache<string, DictionaryEntry | null>(maxEntries, ttlMs);
}

const defaultDictionaryCache = createDictionaryCache();

function lookupOfflineDeinflected(term: string): DictionaryEntry | null {
  const exact = OFFLINE_JAPANESE_DICTIONARY.get(term);
  if (exact) return exact;

  const byReading = OFFLINE_READING_INDEX.get(term);
  if (byReading) return byReading;

  // Lightweight deinflection for common anime verb/adjective suffixes
  const suffixReplacements: Array<[string, string[]]> = [
    ["ます", ["る", "う", "く", "す", "つ", "ぬ", "ぶ", "む"]],
    ["ました", ["る", "う", "く", "す", "つ", "ぬ", "ぶ", "む"]],
    ["ない", ["る", "う", "く", "す", "つ", "ぬ", "ぶ", "む"]],
    ["った", ["る", "う", "つ"]],
    ["って", ["る", "う", "つ"]],
    ["いた", ["く", "ぐ"]],
    ["いて", ["く", "ぐ"]],
    ["た", ["る"]],
    ["て", ["る"]],
    ["かった", ["い"]],
    ["くて", ["い"]],
  ];

  for (let s = 0; s < suffixReplacements.length; s += 1) {
    const [suffix, endings] = suffixReplacements[s];
    if (term.length > suffix.length && term.endsWith(suffix)) {
      const stem = term.slice(0, term.length - suffix.length);
      for (let e = 0; e < endings.length; e += 1) {
        const candidate = `${stem}${endings[e]}`;
        const hit = OFFLINE_JAPANESE_DICTIONARY.get(candidate);
        if (hit) return hit;
      }
    }
  }

  return null;
}

interface JishoApiResponse {
  data?: Array<{
    is_common?: boolean;
    jlpt?: string[];
    japanese?: Array<{ word?: string; reading?: string }>;
    senses?: Array<{
      english_definitions?: string[];
      parts_of_speech?: string[];
    }>;
  }>;
  entries?: Array<{
    word?: string;
    reading?: string;
    meanings?: string[];
    partOfSpeech?: string[];
    jlpt?: string;
    common?: boolean;
  }>;
}

/**
 * Look up a Japanese word or reading using:
 *  1. Bounded LRU/TTL cache
 *  2. Built-in offline anime mini-dictionary (with lightweight deinflection)
 *  3. Optional Jisho API fallback (when `useJishoFallback: true`)
 */
export async function lookupJapaneseTerm(
  rawTerm: string,
  options: DictionaryLookupOptions = {}
): Promise<DictionaryEntry | null> {
  const term = rawTerm.trim();
  if (!term) return null;

  const cache = options.cache ?? defaultDictionaryCache;
  const now = options.now ?? Date.now();

  const cachedEntry = cache.getEntry(term, now);
  if (cachedEntry) {
    return cachedEntry.value;
  }

  // 1. Offline mini-dictionary lookup (instant, zero network)
  const offlineHit = lookupOfflineDeinflected(term);
  if (offlineHit) {
    cache.set(term, offlineHit, now);
    return offlineHit;
  }

  // 2. Optional Jisho API fallback
  if (!options.useJishoFallback) {
    return null;
  }

  const fetchFn = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  if (!fetchFn) {
    return null;
  }

  const endpoint = options.jishoEndpoint ?? DEFAULT_JISHO_ENDPOINT;
  const timeoutMs = Math.max(250, options.timeoutMs ?? 4000);
  const controller = createAbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `${endpoint}?keyword=${encodeURIComponent(term)}`;
    const response = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      return null;
    }

    const payload = (await response.json()) as JishoApiResponse;
    // Support both `/api/dict/jisho` proxy `{ entries: [...] }` and upstream Jisho `{ data: [...] }`
    if (payload && Array.isArray(payload.entries) && payload.entries.length > 0) {
      const proxyFirst = payload.entries[0];
      const proxyEntry: DictionaryEntry = {
        word: proxyFirst.word || term,
        reading: proxyFirst.reading || proxyFirst.word || term,
        meanings: Array.isArray(proxyFirst.meanings) ? proxyFirst.meanings.slice(0, 6) : [],
        partOfSpeech: Array.isArray(proxyFirst.partOfSpeech) ? proxyFirst.partOfSpeech.slice(0, 4) : [],
        source: "jisho",
        jlpt: proxyFirst.jlpt,
        common: Boolean(proxyFirst.common),
      };
      cache.set(term, proxyEntry, now);
      return proxyEntry;
    }

    const first = payload && Array.isArray(payload.data) && payload.data.length > 0 ? payload.data[0] : null;
    if (!first) {
      cache.set(term, null, now);
      return null;
    }

    const jp = Array.isArray(first.japanese) && first.japanese.length > 0 ? first.japanese[0] : undefined;
    const senses = Array.isArray(first.senses) ? first.senses : [];
    const meanings: string[] = [];
    const partOfSpeech: string[] = [];

    for (let i = 0; i < senses.length && meanings.length < 6; i += 1) {
      const sense = senses[i];
      if (Array.isArray(sense.english_definitions)) {
        for (let m = 0; m < sense.english_definitions.length && meanings.length < 6; m += 1) {
          const def = sense.english_definitions[m];
          if (def && !meanings.includes(def)) meanings.push(def);
        }
      }
      if (Array.isArray(sense.parts_of_speech)) {
        for (let p = 0; p < sense.parts_of_speech.length && partOfSpeech.length < 4; p += 1) {
          const pos = sense.parts_of_speech[p];
          if (pos && !partOfSpeech.includes(pos)) partOfSpeech.push(pos);
        }
      }
    }

    if (meanings.length === 0) {
      cache.set(term, null, now);
      return null;
    }

    const entry: DictionaryEntry = {
      word: jp?.word || jp?.reading || term,
      reading: jp?.reading || jp?.word || term,
      meanings,
      partOfSpeech,
      source: "jisho",
      jlpt: Array.isArray(first.jlpt) && first.jlpt.length > 0 ? first.jlpt[0].toUpperCase() : undefined,
      common: Boolean(first.is_common),
    };

    cache.set(term, entry, now);
    return entry;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ═════════════════════════════════════════════════════════════
//  3. 1-Click Anki Export (AnkiConnect, AnkiDroid, APKG JSON, CSV)
// ═════════════════════════════════════════════════════════════

export interface MinedCard {
  id: string;
  expression: string;
  reading: string;
  meaning: string;
  partOfSpeech?: string;
  sentence: string;
  secondaryTranslation?: string;
  animeTitle?: string;
  episodeNumber?: number;
  timestampSeconds?: number;
  timestampLabel?: string;
  screenshotDataUrl?: string;
  tags?: string[];
  createdAt: number;
}

export const DEFAULT_ANKI_CONNECT_URL = "http://127.0.0.1:8765";
export const DEFAULT_ANKI_CONNECT_VERSION = 6;
export const DEFAULT_ANKI_DECK_NAME = "Zenkai::Anime Mining";
export const DEFAULT_ANKI_MODEL_NAME = "Zenkai Immersion Card";

export interface AnkiConnectFieldMap {
  expression?: string;
  reading?: string;
  meaning?: string;
  sentence?: string;
  translation?: string;
  source?: string;
  timestamp?: string;
  picture?: string;
}

export interface AnkiConnectConfig {
  url?: string;
  deckName?: string;
  modelName?: string;
  allowDuplicate?: boolean;
  tags?: string[];
  fieldMap?: AnkiConnectFieldMap;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface AnkiConnectPayload<TParams = Record<string, unknown>> {
  action: string;
  version: number;
  params: TParams;
}

export interface AnkiConnectPictureAttachment {
  data: string;
  filename: string;
  fields: string[];
}

export interface AnkiConnectAddNoteParams {
  note: {
    deckName: string;
    modelName: string;
    fields: Record<string, string>;
    options: {
      allowDuplicate: boolean;
      duplicateScope: "deck";
    };
    tags: string[];
    picture?: AnkiConnectPictureAttachment[];
  };
}

export interface AnkiConnectResponse<TResult = unknown> {
  result: TResult | null;
  error: string | null;
}

/** Format seconds into `MM:SS` or `H:MM:SS` for card timestamps. */
export function formatMediaTimestamp(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(secs)}`;
  return `${pad(minutes)}:${pad(secs)}`;
}

function sanitizeFilenamePart(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 32) || "card";
}

function parseScreenshotDataUrl(
  dataUrl: string | undefined,
  card: MinedCard
): { base64: string; ext: string; filename: string } | null {
  if (!dataUrl) return null;
  const trimmed = dataUrl.trim();
  const match = /^data:image\/([a-z0-9+.-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) return null;

  const rawSubtype = match[1].toLowerCase();
  const ext = rawSubtype === "jpeg" ? "jpg" : rawSubtype.replace(/[^a-z0-9]/g, "") || "png";
  const base64 = match[2].replace(/\s+/g, "");
  if (!base64) return null;

  const epPart = card.episodeNumber ? `ep${card.episodeNumber}` : "ep0";
  const tsPart =
    card.timestampSeconds !== undefined && Number.isFinite(card.timestampSeconds)
      ? `${Math.floor(Math.max(0, card.timestampSeconds))}s`
      : "0s";
  const filename = `zenkai_${sanitizeFilenamePart(card.id)}_${epPart}_${tsPart}.${ext}`;
  return { base64, ext, filename };
}

function buildSourceLabel(card: MinedCard): string {
  const parts: string[] = [];
  if (card.animeTitle) parts.push(card.animeTitle);
  if (card.episodeNumber !== undefined && Number.isFinite(card.episodeNumber)) {
    parts.push(`Ep ${card.episodeNumber}`);
  }
  return parts.join(" — ");
}

/**
 * Build a generic AnkiConnect JSON-RPC v6 payload (`version`, `deckNames`, `modelNames`, `addNote`, etc.).
 */
export function buildAnkiConnectPayload<TParams = Record<string, unknown>>(
  action: string,
  params: TParams = {} as TParams,
  version = DEFAULT_ANKI_CONNECT_VERSION
): AnkiConnectPayload<TParams> {
  return {
    action,
    version,
    params,
  };
}

/**
 * Build an AnkiConnect `addNote` JSON-RPC payload with optional screenshot `picture` attachment.
 */
export function buildAnkiConnectAddNotePayload(
  card: MinedCard,
  config: AnkiConnectConfig = {}
): AnkiConnectPayload<AnkiConnectAddNoteParams> {
  const fm = config.fieldMap ?? {};
  const expressionField = fm.expression ?? "Expression";
  const readingField = fm.reading ?? "Reading";
  const meaningField = fm.meaning ?? "Meaning";
  const sentenceField = fm.sentence ?? "Sentence";
  const translationField = fm.translation ?? "Translation";
  const sourceField = fm.source ?? "Source";
  const timestampField = fm.timestamp ?? "Timestamp";
  const pictureField = fm.picture ?? "Picture";

  const timestampStr = card.timestampLabel || formatMediaTimestamp(card.timestampSeconds);
  const fields: Record<string, string> = {
    [expressionField]: card.expression,
    [readingField]: card.reading,
    [meaningField]: card.meaning,
    [sentenceField]: card.sentence,
    [translationField]: card.secondaryTranslation ?? "",
    [sourceField]: buildSourceLabel(card),
    [timestampField]: timestampStr,
  };

  const mergedTags: string[] = ["zenkai", "immersion-studio"];
  const extraTags = [...(config.tags ?? []), ...(card.tags ?? [])];
  for (let i = 0; i < extraTags.length; i += 1) {
    const tag = extraTags[i].trim().replace(/\s+/g, "_");
    if (tag && !mergedTags.includes(tag)) mergedTags.push(tag);
  }

  const parsedPicture = parseScreenshotDataUrl(card.screenshotDataUrl, card);
  const picture: AnkiConnectPictureAttachment[] | undefined = parsedPicture
    ? [
        {
          data: parsedPicture.base64,
          filename: parsedPicture.filename,
          fields: [pictureField],
        },
      ]
    : undefined;

  return buildAnkiConnectPayload<AnkiConnectAddNoteParams>("addNote", {
    note: {
      deckName: config.deckName ?? DEFAULT_ANKI_DECK_NAME,
      modelName: config.modelName ?? DEFAULT_ANKI_MODEL_NAME,
      fields,
      options: {
        allowDuplicate: Boolean(config.allowDuplicate),
        duplicateScope: "deck",
      },
      tags: mergedTags,
      ...(picture ? { picture } : {}),
    },
  });
}

/**
 * Send a JSON-RPC request to a local AnkiConnect server (`http://127.0.0.1:8765`).
 */
export async function sendAnkiConnectRequest<TResult = unknown, TParams = Record<string, unknown>>(
  action: string,
  params: TParams = {} as TParams,
  config: Pick<AnkiConnectConfig, "url" | "timeoutMs" | "fetchImpl"> = {}
): Promise<AnkiConnectResponse<TResult>> {
  const fetchFn = config.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  if (!fetchFn) {
    return { result: null, error: "Fetch API is unavailable in this environment." };
  }

  const url = config.url ?? DEFAULT_ANKI_CONNECT_URL;
  const timeoutMs = Math.max(250, config.timeoutMs ?? 4000);
  const controller = createAbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildAnkiConnectPayload(action, params)),
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        result: null,
        error: `AnkiConnect HTTP ${response.status}: ${response.statusText || "Request failed"}`,
      };
    }
    const json = (await response.json()) as Partial<AnkiConnectResponse<TResult>>;
    return {
      result: (json.result ?? null) as TResult | null,
      error: typeof json.error === "string" ? json.error : null,
    };
  } catch (err) {
    return {
      result: null,
      error: err instanceof Error ? err.message : "Failed to reach AnkiConnect",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkAnkiConnectVersion(
  config: Pick<AnkiConnectConfig, "url" | "timeoutMs" | "fetchImpl"> = {}
): Promise<AnkiConnectResponse<number>> {
  return sendAnkiConnectRequest<number>("version", {}, config);
}

export async function fetchAnkiConnectDecks(
  config: Pick<AnkiConnectConfig, "url" | "timeoutMs" | "fetchImpl"> = {}
): Promise<AnkiConnectResponse<string[]>> {
  return sendAnkiConnectRequest<string[]>("deckNames", {}, config);
}

export async function fetchAnkiConnectModels(
  config: Pick<AnkiConnectConfig, "url" | "timeoutMs" | "fetchImpl"> = {}
): Promise<AnkiConnectResponse<string[]>> {
  return sendAnkiConnectRequest<string[]>("modelNames", {}, config);
}

export async function exportCardToAnkiConnect(
  card: MinedCard,
  config: AnkiConnectConfig = {}
): Promise<AnkiConnectResponse<number>> {
  const payload = buildAnkiConnectAddNotePayload(card, config);
  return sendAnkiConnectRequest<number, AnkiConnectAddNoteParams>(
    payload.action,
    payload.params,
    config
  );
}

// ── AnkiDroid Intent URL / Payload Helper ────────────────────

export interface AnkiDroidPayload {
  scheme: "anki";
  action: "addnote";
  deck: string;
  model: string;
  fields: Record<string, string>;
  tags: string[];
  intentUrl: string;
}

/**
 * Build an AnkiDroid deep-link payload and `anki://x-callback-url/addnote?...` intent URL.
 */
export function buildAnkiDroidPayload(
  card: MinedCard,
  options: { deckName?: string; modelName?: string; tags?: string[] } = {}
): AnkiDroidPayload {
  const deck = options.deckName ?? DEFAULT_ANKI_DECK_NAME;
  const model = options.modelName ?? DEFAULT_ANKI_MODEL_NAME;
  const timestamp = card.timestampLabel || formatMediaTimestamp(card.timestampSeconds);

  const fields: Record<string, string> = {
    Expression: card.expression,
    Reading: card.reading,
    Meaning: card.meaning,
    Sentence: card.sentence,
    Translation: card.secondaryTranslation ?? "",
    Source: buildSourceLabel(card),
    Timestamp: timestamp,
  };

  const tags: string[] = ["zenkai", "immersion-studio"];
  const extra = [...(options.tags ?? []), ...(card.tags ?? [])];
  for (let i = 0; i < extra.length; i += 1) {
    const t = extra[i].trim().replace(/\s+/g, "_");
    if (t && !tags.includes(t)) tags.push(t);
  }

  const queryParts: string[] = [
    `type=${encodeURIComponent(model)}`,
    `deck=${encodeURIComponent(deck)}`,
    `fldExpression=${encodeURIComponent(fields.Expression)}`,
    `fldReading=${encodeURIComponent(fields.Reading)}`,
    `fldMeaning=${encodeURIComponent(fields.Meaning)}`,
    `fldSentence=${encodeURIComponent(fields.Sentence)}`,
    `fldTranslation=${encodeURIComponent(fields.Translation)}`,
    `fldSource=${encodeURIComponent(fields.Source)}`,
    `fldTimestamp=${encodeURIComponent(fields.Timestamp)}`,
    `tags=${encodeURIComponent(tags.join(" "))}`,
  ];

  const intentUrl = `anki://x-callback-url/addnote?${queryParts.join("&")}`;

  return {
    scheme: "anki",
    action: "addnote",
    deck,
    model,
    fields,
    tags,
    intentUrl,
  };
}

export function buildAnkiDroidIntentUrl(
  card: MinedCard,
  options: { deckName?: string; modelName?: string; tags?: string[] } = {}
): string {
  return buildAnkiDroidPayload(card, options).intentUrl;
}

// ── .apkg-Ready JSON & RFC-4180 CSV Exporters ────────────────

export interface ApkgMediaDescriptor {
  filename: string;
  mimeType: string;
  base64: string;
}

export interface ApkgJsonNote {
  guid: string;
  fields: {
    Expression: string;
    Reading: string;
    Meaning: string;
    Sentence: string;
    Translation: string;
    Source: string;
    Timestamp: string;
    Picture: string;
  };
  tags: string[];
  createdAt: number;
}

export interface ApkgReadyExport {
  schemaVersion: 1;
  generator: "zenkai-immersion-studio";
  exportedAt: string;
  deckName: string;
  modelName: string;
  notes: ApkgJsonNote[];
  media: ApkgMediaDescriptor[];
}

/**
 * Export mined cards into an `.apkg`-ready structured JSON package with
 * deterministic media references for offline Anki deck packaging.
 */
export function exportCardsToApkgJson(
  cards: readonly MinedCard[],
  options: { deckName?: string; modelName?: string; exportedAt?: string } = {}
): string {
  const media: ApkgMediaDescriptor[] = [];
  const notes: ApkgJsonNote[] = [];

  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i];
    const parsedPic = parseScreenshotDataUrl(card.screenshotDataUrl, card);
    let pictureTag = "";
    if (parsedPic) {
      pictureTag = `<img src="${parsedPic.filename}">`;
      media.push({
        filename: parsedPic.filename,
        mimeType: parsedPic.ext === "jpg" ? "image/jpeg" : `image/${parsedPic.ext}`,
        base64: parsedPic.base64,
      });
    }

    const tags: string[] = ["zenkai", "immersion-studio"];
    const cardTags = card.tags ?? [];
    for (let t = 0; t < cardTags.length; t += 1) {
      const cleaned = cardTags[t].trim().replace(/\s+/g, "_");
      if (cleaned && !tags.includes(cleaned)) tags.push(cleaned);
    }

    notes.push({
      guid: card.id,
      fields: {
        Expression: card.expression,
        Reading: card.reading,
        Meaning: card.meaning,
        Sentence: card.sentence,
        Translation: card.secondaryTranslation ?? "",
        Source: buildSourceLabel(card),
        Timestamp: card.timestampLabel || formatMediaTimestamp(card.timestampSeconds),
        Picture: pictureTag,
      },
      tags,
      createdAt: card.createdAt,
    });
  }

  const payload: ApkgReadyExport = {
    schemaVersion: 1,
    generator: "zenkai-immersion-studio",
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    deckName: options.deckName ?? DEFAULT_ANKI_DECK_NAME,
    modelName: options.modelName ?? DEFAULT_ANKI_MODEL_NAME,
    notes,
    media,
  };

  return JSON.stringify(payload, null, 2);
}

/** Escape a single cell according to RFC-4180 CSV rules. */
export function escapeCsvField(value: string): string {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const CSV_HEADERS = [
  "Expression",
  "Reading",
  "Meaning",
  "Sentence",
  "Translation",
  "Source",
  "Timestamp",
  "Picture",
  "Tags",
] as const;

/**
 * Export mined cards as strict RFC-4180 CSV (`\r\n` line endings, quoted escaping).
 */
export function exportCardsToCsv(
  cards: readonly MinedCard[],
  options: { includeHeader?: boolean } = {}
): string {
  const includeHeader = options.includeHeader !== false;
  const rows: string[] = [];

  if (includeHeader) {
    rows.push(CSV_HEADERS.map((h) => escapeCsvField(h)).join(","));
  }

  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i];
    const parsedPic = parseScreenshotDataUrl(card.screenshotDataUrl, card);
    const pictureRef = parsedPic ? `<img src="${parsedPic.filename}">` : "";
    const timestamp = card.timestampLabel || formatMediaTimestamp(card.timestampSeconds);
    const tags = (card.tags ?? []).join(" ");

    const cells = [
      card.expression,
      card.reading,
      card.meaning,
      card.sentence,
      card.secondaryTranslation ?? "",
      buildSourceLabel(card),
      timestamp,
      pictureRef,
      tags,
    ];
    rows.push(cells.map((cell) => escapeCsvField(cell)).join(","));
  }

  return `${rows.join("\r\n")}\r\n`;
}

// ═════════════════════════════════════════════════════════════
//  4. Subtitle-Aware Smart Speed Controller
// ═════════════════════════════════════════════════════════════

export interface SmartSpeedConfig {
  /** Whether Smart Speed is enabled (default: true). */
  enabled: boolean;
  /** Playback speed during dialogue cues (default: 1.0). */
  baseSpeed: number;
  /** Boosted playback speed during long silent gaps (default: 1.35; typical 1.25–1.5). */
  fastSpeed: number;
  /** Minimum silent gap duration in seconds before boosting (default: 2.5). */
  minSilenceGapSec: number;
  /** Padding before a cue starts where speed returns to baseSpeed (default: 0.25s). */
  leadInSec: number;
  /** Padding after a cue ends before boosting begins (default: 0.2s). */
  leadOutSec: number;
  /** Minimum allowed playback rate clamp (default: 0.5). */
  minSpeed: number;
  /** Maximum allowed playback rate clamp (default: 2.0). */
  maxSpeed: number;
}

export const DEFAULT_SMART_SPEED_CONFIG: Readonly<SmartSpeedConfig> = {
  enabled: true,
  baseSpeed: 1.0,
  fastSpeed: 1.35,
  minSilenceGapSec: 2.5,
  leadInSec: 0.25,
  leadOutSec: 0.2,
  minSpeed: 0.5,
  maxSpeed: 2.0,
};

export type SmartSpeedMode = "disabled" | "dialogue" | "short-gap" | "fast-forward";

export interface SmartSpeedState {
  mode: SmartSpeedMode;
  targetSpeed: number;
  inDialogue: boolean;
  gapDurationSec: number;
  remainingGapSec: number | null;
  nextDialogueAt: number | null;
}

interface MergedInterval {
  start: number;
  end: number;
}

function clampSpeed(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function mergeDialogueIntervals(cues: readonly VttCue[]): MergedInterval[] {
  const sorted = sanitizeSortedCues(cues);
  if (sorted.length === 0) return [];

  const merged: MergedInterval[] = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cue = sorted[i];
    const last = merged[merged.length - 1];
    if (cue.start <= last.end) {
      if (cue.end > last.end) last.end = cue.end;
    } else {
      merged.push({ start: cue.start, end: cue.end });
    }
  }
  return merged;
}

/**
 * Pure, deterministic evaluator for subtitle-aware Smart Speed.
 *
 * - Plays at `baseSpeed` during any dialogue cue (expanded by `leadInSec` /
 *   `leadOutSec` so speech is never clipped).
 * - Ramps to `fastSpeed` (e.g. 1.25x–1.5x) only during silent gaps strictly
 *   longer than `minSilenceGapSec` (default: 2.5s).
 */
export function computeSmartSpeedState(
  cues: readonly VttCue[],
  currentTimeSec: number,
  partialConfig: Partial<SmartSpeedConfig> = {}
): SmartSpeedState {
  const minSpeed = Math.max(
    0.25,
    Number.isFinite(partialConfig.minSpeed)
      ? (partialConfig.minSpeed as number)
      : DEFAULT_SMART_SPEED_CONFIG.minSpeed
  );
  const maxSpeed = Math.max(
    minSpeed,
    Number.isFinite(partialConfig.maxSpeed)
      ? (partialConfig.maxSpeed as number)
      : DEFAULT_SMART_SPEED_CONFIG.maxSpeed
  );
  const baseSpeed = clampSpeed(
    partialConfig.baseSpeed ?? DEFAULT_SMART_SPEED_CONFIG.baseSpeed,
    minSpeed,
    maxSpeed
  );
  const fastSpeed = clampSpeed(
    Math.max(baseSpeed, partialConfig.fastSpeed ?? DEFAULT_SMART_SPEED_CONFIG.fastSpeed),
    baseSpeed,
    maxSpeed
  );
  const enabled = partialConfig.enabled ?? DEFAULT_SMART_SPEED_CONFIG.enabled;
  const minSilenceGapSec = Math.max(
    0,
    Number.isFinite(partialConfig.minSilenceGapSec)
      ? (partialConfig.minSilenceGapSec as number)
      : DEFAULT_SMART_SPEED_CONFIG.minSilenceGapSec
  );
  const leadInSec = Math.max(
    0,
    Number.isFinite(partialConfig.leadInSec)
      ? (partialConfig.leadInSec as number)
      : DEFAULT_SMART_SPEED_CONFIG.leadInSec
  );
  const leadOutSec = Math.max(
    0,
    Number.isFinite(partialConfig.leadOutSec)
      ? (partialConfig.leadOutSec as number)
      : DEFAULT_SMART_SPEED_CONFIG.leadOutSec
  );

  if (!enabled) {
    return {
      mode: "disabled",
      targetSpeed: baseSpeed,
      inDialogue: false,
      gapDurationSec: 0,
      remainingGapSec: null,
      nextDialogueAt: null,
    };
  }

  const t = Number.isFinite(currentTimeSec) ? Math.max(0, currentTimeSec) : 0;
  const intervals = mergeDialogueIntervals(cues);

  if (intervals.length === 0) {
    return {
      mode: "dialogue",
      targetSpeed: baseSpeed,
      inDialogue: false,
      gapDurationSec: 0,
      remainingGapSec: null,
      nextDialogueAt: null,
    };
  }

  // Binary search for the first interval whose start > t
  let lo = 0;
  let hi = intervals.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid].start <= t) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const prev = lo > 0 ? intervals[lo - 1] : null;
  const next = lo < intervals.length ? intervals[lo] : null;

  // Inside active dialogue or within lead-out / lead-in speech safety padding
  const inPrevDialogue = prev !== null && t <= prev.end + leadOutSec;
  const inNextLeadIn = next !== null && t >= next.start - leadInSec;

  if (inPrevDialogue || inNextLeadIn) {
    return {
      mode: "dialogue",
      targetSpeed: baseSpeed,
      inDialogue: true,
      gapDurationSec: 0,
      remainingGapSec: next ? Math.max(0, next.start - t) : null,
      nextDialogueAt: next ? next.start : null,
    };
  }

  // Compute the silent gap bounds between `prev` and `next`
  const gapStart = prev ? prev.end : 0;
  const gapEnd = next ? next.start : Infinity;
  const gapDurationSec = Number.isFinite(gapEnd) ? Math.max(0, gapEnd - gapStart) : Infinity;
  const remainingGapSec = Number.isFinite(gapEnd) ? Math.max(0, gapEnd - leadInSec - t) : null;

  if (gapDurationSec > minSilenceGapSec) {
    return {
      mode: "fast-forward",
      targetSpeed: fastSpeed,
      inDialogue: false,
      gapDurationSec: Number.isFinite(gapDurationSec) ? Number(gapDurationSec.toFixed(3)) : Infinity,
      remainingGapSec: remainingGapSec !== null ? Number(remainingGapSec.toFixed(3)) : null,
      nextDialogueAt: next ? next.start : null,
    };
  }

  return {
    mode: "short-gap",
    targetSpeed: baseSpeed,
    inDialogue: false,
    gapDurationSec: Number(gapDurationSec.toFixed(3)),
    remainingGapSec: remainingGapSec !== null ? Number(remainingGapSec.toFixed(3)) : null,
    nextDialogueAt: next ? next.start : null,
  };
}

export interface SmartSpeedController {
  getConfig: () => SmartSpeedConfig;
  updateConfig: (patch: Partial<SmartSpeedConfig>) => SmartSpeedConfig;
  evaluate: (cues: readonly VttCue[], currentTimeSec: number) => SmartSpeedState;
  getLastState: () => SmartSpeedState | null;
  reset: () => void;
}

/**
 * Stateful Smart Speed controller wrapper for seamless integration with
 * `<video>` playback loops without coupling to React or DOM APIs.
 */
export function createSmartSpeedController(
  initialConfig: Partial<SmartSpeedConfig> = {}
): SmartSpeedController {
  let config: SmartSpeedConfig = {
    ...DEFAULT_SMART_SPEED_CONFIG,
    ...initialConfig,
  };
  let lastState: SmartSpeedState | null = null;

  return {
    getConfig() {
      return { ...config };
    },
    updateConfig(patch) {
      config = { ...config, ...patch };
      return { ...config };
    },
    evaluate(cues, currentTimeSec) {
      lastState = computeSmartSpeedState(cues, currentTimeSec, config);
      return lastState;
    },
    getLastState() {
      return lastState;
    },
    reset() {
      lastState = null;
    },
  };
}

export interface ResolveSmartSpeedPlaybackRateOptions {
  cues: readonly VttCue[];
  currentTimeSec: number;
  baseSpeed: number;
  smartSpeedConfig?: Partial<SmartSpeedConfig> | null;
  subtitlesAvailable: boolean;
  holdBoostActive?: boolean;
}

/**
 * Resolves the target `video.playbackRate` for `<video>` integration.
 *
 * - Returns `null` while Hold-to-2x boost is active so Smart Speed never fights user hold boost.
 * - Restores `baseSpeed` immediately when Smart Speed is disabled or subtitles are unavailable.
 * - Dynamically speeds up during non-dialogue gaps and restores `baseSpeed` during dialogue cues.
 */
export function resolveSmartSpeedPlaybackRate(
  options: ResolveSmartSpeedPlaybackRateOptions
): number | null {
  if (options.holdBoostActive) return null;
  const safeBase = Number.isFinite(options.baseSpeed) && options.baseSpeed > 0 ? options.baseSpeed : 1;
  const cfg = options.smartSpeedConfig;
  if (!cfg || !cfg.enabled || !options.subtitlesAvailable || options.cues.length === 0) {
    return safeBase;
  }
  const state = computeSmartSpeedState(options.cues, options.currentTimeSec, {
    ...cfg,
    baseSpeed: safeBase,
  });
  return state.targetSpeed;
}

// ═════════════════════════════════════════════════════════════
//  5. Immersion Studio v2: Worker TinySegmenter, Sharded IDB
//     JMdict, 15s PCM Ring Buffer (<5ms WAV), & rVFC A-B Loop
// ═════════════════════════════════════════════════════════════

export const JMDICT_SHARD_COUNT = 16;
const JMDICT_DB_NAME = "zenkai-jmdict-sharded-v1";

export function computeJmdictShardId(word: string): number {
  if (!word) return 0;
  let hash = 2166136261;
  for (let i = 0; i < word.length; i += 1) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % JMDICT_SHARD_COUNT;
}

/**
 * 16-shard offline JMdict store backed by IndexedDB with an automatic
 * in-memory shard fallback for SSR / private mode / restricted WebViews.
 */
export class ShardedJmdictStore {
  private readonly memShards = new Map<number, Map<string, DictionaryEntry>>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readonly useIndexedDb: boolean;

  constructor(options: { useIndexedDb?: boolean } = {}) {
    this.useIndexedDb =
      options.useIndexedDb !== false &&
      typeof indexedDB !== "undefined" &&
      typeof indexedDB.open === "function";
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (!this.useIndexedDb) return Promise.resolve(null);
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(JMDICT_DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (let i = 0; i < JMDICT_SHARD_COUNT; i += 1) {
            const storeName = `shard_${i}`;
            if (!db.objectStoreNames.contains(storeName)) {
              db.createObjectStore(storeName, { keyPath: "word" });
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async putEntries(entries: readonly DictionaryEntry[]): Promise<number> {
    if (!entries.length) return 0;
    const byShard = new Map<number, DictionaryEntry[]>();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || !entry.word) continue;
      const shardId = computeJmdictShardId(entry.word);
      let mem = this.memShards.get(shardId);
      if (!mem) {
        mem = new Map<string, DictionaryEntry>();
        this.memShards.set(shardId, mem);
      }
      mem.set(entry.word, entry);
      let list = byShard.get(shardId);
      if (!list) {
        list = [];
        byShard.set(shardId, list);
      }
      list.push(entry);
    }

    const db = await this.openDb();
    if (db) {
      for (const [shardId, list] of byShard.entries()) {
        await new Promise<void>((resolve) => {
          try {
            const tx = db.transaction(`shard_${shardId}`, "readwrite");
            const store = tx.objectStore(`shard_${shardId}`);
            for (let i = 0; i < list.length; i += 1) {
              store.put(list[i]);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
          } catch {
            resolve();
          }
        });
      }
    }
    return entries.length;
  }

  async lookup(word: string): Promise<DictionaryEntry | null> {
    const clean = word.trim();
    if (!clean) return null;
    const shardId = computeJmdictShardId(clean);
    const memHit = this.memShards.get(shardId)?.get(clean);
    if (memHit) return memHit;

    const db = await this.openDb();
    if (!db) return null;
    return await new Promise<DictionaryEntry | null>((resolve) => {
      try {
        const tx = db.transaction(`shard_${shardId}`, "readonly");
        const store = tx.objectStore(`shard_${shardId}`);
        const req = store.get(clean);
        req.onsuccess = () => {
          const res = (req.result as DictionaryEntry | undefined) ?? null;
          if (res) {
            let mem = this.memShards.get(shardId);
            if (!mem) {
              mem = new Map<string, DictionaryEntry>();
              this.memShards.set(shardId, mem);
            }
            mem.set(clean, res);
          }
          resolve(res);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
}

let sharedJmdictStore: ShardedJmdictStore | null = null;
export function getSharedJmdictStore(): ShardedJmdictStore {
  if (!sharedJmdictStore) {
    sharedJmdictStore = new ShardedJmdictStore();
  }
  return sharedJmdictStore;
}

let jpWorkerInstance: Worker | null = null;
let jpWorkerReqId = 1;
const jpWorkerPending = new Map<number, (segments: string[]) => void>();

function getJpTokenizerWorker(): Worker | null {
  if (typeof Worker === "undefined") return null;
  if (jpWorkerInstance) return jpWorkerInstance;
  try {
    const worker = new Worker(new URL("../workers/jpTokenizerWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<{ id: number; segments: string[] }>) => {
      const data = event.data;
      if (!data || typeof data.id !== "number") return;
      const resolver = jpWorkerPending.get(data.id);
      if (resolver) {
        jpWorkerPending.delete(data.id);
        resolver(Array.isArray(data.segments) ? data.segments : []);
      }
    };
    worker.onerror = () => {
      for (const resolver of jpWorkerPending.values()) {
        resolver([]);
      }
      jpWorkerPending.clear();
      jpWorkerInstance = null;
    };
    jpWorkerInstance = worker;
    return worker;
  } catch {
    return null;
  }
}

/**
 * Tokenizes Japanese text off the main thread via `jpTokenizerWorker` when
 * available, falling back seamlessly to `tokenizeJapanese()` on older browsers.
 */
export async function tokenizeJapaneseAsync(text: string): Promise<JapaneseToken[]> {
  if (!text) return [];
  const worker = getJpTokenizerWorker();
  if (!worker) {
    return tokenizeJapanese(text);
  }
  const id = jpWorkerReqId++;
  const segments = await new Promise<string[]>((resolve) => {
    const timer = setTimeout(() => {
      jpWorkerPending.delete(id);
      resolve([]);
    }, 300);
    jpWorkerPending.set(id, (segs) => {
      clearTimeout(timer);
      resolve(segs);
    });
    try {
      worker.postMessage({ id, text });
    } catch {
      clearTimeout(timer);
      jpWorkerPending.delete(id);
      resolve([]);
    }
  });

  if (!segments.length) {
    return tokenizeJapanese(text);
  }

  // Enrich worker-produced segments with dictionary readings/lemmas
  const tokens: JapaneseToken[] = [];
  let offset = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    const sub = tokenizeJapanese(seg);
    for (let j = 0; j < sub.length; j += 1) {
      const tok = sub[j];
      tokens.push({
        ...tok,
        start: offset + tok.start,
        end: offset + tok.end,
      });
    }
    offset += seg.length;
  }
  return tokens;
}

/**
 * 15-second circular PCM audio ring buffer for instant `<5ms` WAV Anki clip mining.
 */
export const PCM_RING_BUFFER_SECONDS = 15;

export class PcmAudioRingBuffer {
  readonly sampleRate: number;
  readonly capacitySamples: number;
  private readonly buffer: Float32Array;
  private writeIndex = 0;
  private totalWritten = 0;

  constructor(sampleRate = 48_000, durationSeconds = PCM_RING_BUFFER_SECONDS) {
    this.sampleRate = Math.max(8_000, Math.min(96_000, Math.floor(sampleRate)));
    this.capacitySamples = Math.max(
      this.sampleRate,
      Math.floor(this.sampleRate * Math.max(1, durationSeconds))
    );
    this.buffer = new Float32Array(this.capacitySamples);
  }

  push(samples: Float32Array): void {
    const len = samples.length;
    if (len === 0) return;
    if (len >= this.capacitySamples) {
      this.buffer.set(samples.subarray(len - this.capacitySamples));
      this.writeIndex = 0;
      this.totalWritten += len;
      return;
    }
    const firstPart = Math.min(len, this.capacitySamples - this.writeIndex);
    this.buffer.set(samples.subarray(0, firstPart), this.writeIndex);
    if (firstPart < len) {
      this.buffer.set(samples.subarray(firstPart), 0);
    }
    this.writeIndex = (this.writeIndex + len) % this.capacitySamples;
    this.totalWritten += len;
  }

  getAvailableSeconds(): number {
    return Math.min(this.totalWritten, this.capacitySamples) / this.sampleRate;
  }

  /**
   * Extracts the last `durationSec` seconds of mono PCM samples in chronological order.
   */
  extractRecent(durationSec: number): Float32Array {
    const available = Math.min(this.totalWritten, this.capacitySamples);
    const requested = Math.min(
      available,
      Math.max(0, Math.floor(Math.max(0.1, durationSec) * this.sampleRate))
    );
    const out = new Float32Array(requested);
    if (requested === 0) return out;
    const start = (this.writeIndex - requested + this.capacitySamples) % this.capacitySamples;
    const firstPart = Math.min(requested, this.capacitySamples - start);
    out.set(this.buffer.subarray(start, start + firstPart), 0);
    if (firstPart < requested) {
      out.set(this.buffer.subarray(0, requested - firstPart), firstPart);
    }
    return out;
  }

  clear(): void {
    this.buffer.fill(0);
    this.writeIndex = 0;
    this.totalWritten = 0;
  }
}

/**
 * Encodes mono Float32 PCM samples (`-1..1`) into a standard 16-bit PCM RIFF/WAV
 * `Uint8Array` in `<5ms` for instant Anki audio card mining.
 */
export function encodeWavFromPcm(samples: Float32Array, sampleRate: number): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = samples.length * 2;
  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      out[offset + i] = str.charCodeAt(i);
    }
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return out;
}

export interface PcmRingTapHandle {
  readonly ring: PcmAudioRingBuffer;
  exportClipWav: (durationSec?: number) => Uint8Array;
  detach: () => void;
}

/**
 * Passively taps the singleton `AudioPipelineManager` into a 15-second PCM
 * ring buffer without ever closing the shared `AudioContext`.
 */
export function attachPcmRingBufferTap(video: HTMLMediaElement): PcmRingTapHandle | null {
  const graph = audioPipelineManager.acquire(video);
  if (!graph) return null;

  const ring = new PcmAudioRingBuffer(graph.ctx.sampleRate || 48_000, PCM_RING_BUFFER_SECONDS);
  const tapId = "immersion-pcm-ring";
  let timer: ReturnType<typeof setInterval> | null = null;

  const analyser = graph.ctx.createAnalyser();
  analyser.fftSize = 2048;
  const attached = audioPipelineManager.attachTap(video, tapId, analyser);

  if (attached && typeof analyser.getFloatTimeDomainData === "function") {
    const scratch = new Float32Array(analyser.fftSize);
    timer = setInterval(() => {
      if (video.paused || video.ended) return;
      try {
        analyser.getFloatTimeDomainData(scratch);
        ring.push(scratch);
      } catch {
        /* ignore tap read errors */
      }
    }, Math.max(20, Math.round((analyser.fftSize / ring.sampleRate) * 1000)));
  }

  return {
    ring,
    exportClipWav(durationSec = 4) {
      const pcm = ring.extractRecent(durationSec);
      return encodeWavFromPcm(pcm, ring.sampleRate);
    },
    detach() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      // Passive detach — NEVER closes shared AudioContext!
      audioPipelineManager.detachTap(video, tapId);
    },
  };
}

export interface RvfcAbLoopHandle {
  stop: () => void;
}

type VideoWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    callback: (now: number, metadata: { mediaTime: number }) => void
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/**
 * Frame-accurate A-B loop controller driven by `requestVideoFrameCallback`
 * with an automatic `requestAnimationFrame` fallback for older browsers.
 */
export function createRvfcAbLoopController(
  video: HTMLVideoElement,
  getBounds: () => { a: number | null; b: number | null },
  onLoopSeek?: (targetSec: number) => void
): RvfcAbLoopHandle {
  const rvfcVideo = video as VideoWithRvfc;
  let stopped = false;
  let rvfcId: number | null = null;
  let rafId: number | null = null;

  const checkLoop = (mediaTime: number) => {
    const { a, b } = getBounds();
    if (a !== null && b !== null && b > a + 0.05 && mediaTime >= b - 0.016) {
      video.currentTime = a;
      onLoopSeek?.(a);
    }
  };

  if (typeof rvfcVideo.requestVideoFrameCallback === "function") {
    const step = (_now: number, meta: { mediaTime: number }) => {
      if (stopped) return;
      const t = Number.isFinite(meta?.mediaTime) ? meta.mediaTime : video.currentTime;
      checkLoop(t);
      rvfcId = rvfcVideo.requestVideoFrameCallback!(step);
    };
    rvfcId = rvfcVideo.requestVideoFrameCallback(step);
  } else if (typeof requestAnimationFrame === "function") {
    const step = () => {
      if (stopped) return;
      checkLoop(video.currentTime);
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  }

  return {
    stop() {
      stopped = true;
      if (rvfcId !== null && typeof rvfcVideo.cancelVideoFrameCallback === "function") {
        rvfcVideo.cancelVideoFrameCallback(rvfcId);
        rvfcId = null;
      }
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    },
  };
}

