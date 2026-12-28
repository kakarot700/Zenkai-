// ─────────────────────────────────────────────────────────────
//  Source Quality Classifier & Liquid Glass Badges
//
//  Classifies streams, filenames, and titles into:
//    CAM | TS | HDTS | HD | WEB | BD | UNKNOWN
//  without false positives on HLS `.ts` segment extensions or
//  `webvtt` / `camera` words.
// ─────────────────────────────────────────────────────────────

export type SourceQualityTier = "CAM" | "TS" | "HDTS" | "HD" | "WEB" | "BD" | "UNKNOWN";

export type QualityBadgeTone = "cam" | "hd" | "web" | "bd" | "neutral";

export interface SourceQualityInput {
  url?: string | null;
  filename?: string | null;
  title?: string | null;
  label?: string | null;
  metadata?: string | null;
}

export interface SourceQualityClassification {
  tier: SourceQualityTier;
  isCamTier: boolean;
  isUpgradeTarget: boolean;
  label: string;
  shortLabel: string;
  badgeTone: QualityBadgeTone;
  recommendCamAudioDsp: boolean;
  recommendCamRestoreShader: boolean;
  matchedToken: string | null;
}

const CAM_TIERS = new Set<SourceQualityTier>(["CAM", "TS", "HDTS"]);
const UPGRADE_TIERS = new Set<SourceQualityTier>(["HD", "WEB", "BD"]);

function sanitizeCandidateText(input: SourceQualityInput): string {
  const parts: string[] = [];

  if (input.filename) parts.push(input.filename);
  if (input.title) parts.push(input.title);
  if (input.label) parts.push(input.label);
  if (input.metadata) parts.push(input.metadata);

  if (input.url) {
    let cleanedUrl = input.url;
    try {
      const parsed = new URL(input.url);
      cleanedUrl = `${parsed.hostname} ${decodeURIComponent(parsed.pathname)} ${parsed.search}`;
    } catch {
      // Keep raw string for relative or blob URLs
    }
    // Strip HLS `.ts` / `.mts` / `.m2ts` segment file extensions and `webvtt` tokens
    cleanedUrl = cleanedUrl
      .replace(/\.(?:m2?)?ts(?=(?:[?#\s]|$))/gi, " ")
      .replace(/\bwebvtt\b/gi, " ")
      .replace(/\bwebcam\b/gi, " ");
    parts.push(cleanedUrl);
  }

  return parts
    .join(" ")
    .replace(/\.(?:m2?)?ts(?=(?:[?#\s]|$))/gi, " ")
    .replace(/\bwebvtt\b/gi, " ")
    .replace(/\bcamera\b/gi, " ");
}

interface TierRule {
  tier: SourceQualityTier;
  pattern: RegExp;
}

/**
 * Precedence matters:
 *  1. HDTS before TS/HD (so "HDTS" or "HD-TS" isn't downgraded to TS or falsely upgraded to HD)
 *  2. CAM before HD (so "HDCAM" is classified as CAM, never HD!)
 *  3. TS before HD (so "1080p TS" or "TELESYNC" is classified as TS, never HD!)
 *  4. BD before WEB/HD (Blu-ray rip/remux is highest tier)
 *  5. WEB before generic HD (WEB-DL / WEBRip)
 *  6. HD (1080p / 720p / 4K / UHD / HDRip / HDTV / HD)
 */
const QUALITY_RULES: readonly TierRule[] = [
  {
    tier: "HDTS",
    pattern: /(?:^|[\s._\-[\](\\/])(hd[-.\s]?ts|hd[-.\s]?telesync)(?=$|[\s._\-[\](\\/])/i,
  },
  {
    tier: "CAM",
    pattern:
      /(?:^|[\s._\-[\](\\/])(hd[-.\s]?cam|cam[-.\s]?rip|theater[-.\s]?cam|cinema[-.\s]?cam|cam)(?=$|[\s._\-[\](\\/])/i,
  },
  {
    tier: "TS",
    pattern:
      /(?:^|[\s._\-[\](\\/])(telesync|tele[-.\s]?sync|ts[-.\s]?rip|pdvd|ts)(?=$|[\s._\-[\](\\/])/i,
  },
  {
    tier: "BD",
    pattern:
      /(?:^|[\s._\-[\](\\/])(bd[-.\s]?remux|bd[-.\s]?rip|blu[-.\s]?ray|bdmv|bdr|bd)(?=$|[\s._\-[\](\\/])/i,
  },
  {
    tier: "WEB",
    pattern:
      /(?:^|[\s._\-[\](\\/])(web[-.\s]?dl|web[-.\s]?rip|webdl|webrip|crunchyroll|hidive|amzn|dsnp|nf[-.\s]?web|web)(?=$|[\s._\-[\](\\/])/i,
  },
  {
    tier: "HD",
    pattern:
      /(?:^|[\s._\-[\](\\/])(2160p|1080p|720p|4k|uhd|fhd|hd[-.\s]?rip|hdtv|hd)(?=$|[\s._\-[\](\\/])/i,
  },
];

function buildClassification(
  tier: SourceQualityTier,
  matchedToken: string | null
): SourceQualityClassification {
  const isCamTier = CAM_TIERS.has(tier);
  const isUpgradeTarget = UPGRADE_TIERS.has(tier);

  switch (tier) {
    case "CAM":
      return {
        tier,
        isCamTier,
        isUpgradeTarget,
        label: "CAM Rip",
        shortLabel: "CAM",
        badgeTone: "cam",
        recommendCamAudioDsp: true,
        recommendCamRestoreShader: true,
        matchedToken,
      };
    case "TS":
      return {
        tier,
        isCamTier,
        isUpgradeTarget,
        label: "Telesync",
        shortLabel: "TS",
        badgeTone: "cam",
        recommendCamAudioDsp: true,
        recommendCamRestoreShader: true,
        matchedToken,
      };
    case "HDTS":
      return {
        tier,
        isCamTier,
        isUpgradeTarget,
        label: "HD Telesync",
        shortLabel: "HDTS",
        badgeTone: "cam",
        recommendCamAudioDsp: true,
        recommendCamRestoreShader: true,
        matchedToken,
      };
    case "BD":
      return {
        tier,
        isCamTier,
        isUpgradeTarget,
        label: "Blu-ray",
        shortLabel: "BD",
        badgeTone: "bd",
        recommendCamAudioDsp: false,
        recommendCamRestoreShader: false,
        matchedToken,
      };
    case "WEB":
      return {
        tier,
        isCamTier,
        isUpgradeTarget,
        label: "WEB-DL",
        shortLabel: "WEB",
        badgeTone: "web",
        recommendCamAudioDsp: false,
        recommendCamRestoreShader: false,
        matchedToken,
      };
    case "HD":
      return {
        tier,
        isCamTier,
        isUpgradeTarget,
        label: "HD",
        shortLabel: "HD",
        badgeTone: "hd",
        recommendCamAudioDsp: false,
        recommendCamRestoreShader: false,
        matchedToken,
      };
    default:
      return {
        tier: "UNKNOWN",
        isCamTier: false,
        isUpgradeTarget: false,
        label: "Standard",
        shortLabel: "",
        badgeTone: "neutral",
        recommendCamAudioDsp: false,
        recommendCamRestoreShader: false,
        matchedToken: null,
      };
  }
}

/**
 * Classifies a stream/file/title into `CAM | TS | HDTS | HD | WEB | BD | UNKNOWN`.
 */
export function classifySourceQuality(input: SourceQualityInput): SourceQualityClassification {
  const haystack = sanitizeCandidateText(input);
  if (!haystack.trim()) return buildClassification("UNKNOWN", null);

  for (let i = 0; i < QUALITY_RULES.length; i += 1) {
    const rule = QUALITY_RULES[i];
    const match = rule.pattern.exec(haystack);
    if (match) {
      return buildClassification(rule.tier, match[1] ?? match[0]);
    }
  }

  return buildClassification("UNKNOWN", null);
}

export function isCamQualityTier(tier: SourceQualityTier): boolean {
  return CAM_TIERS.has(tier);
}

export function isHighDefinitionTier(tier: SourceQualityTier): boolean {
  return UPGRADE_TIERS.has(tier);
}

/** Returns Tailwind classes for crisp Liquid Glass quality badges. */
export function qualityBadgeClasses(tone: QualityBadgeTone): string {
  switch (tone) {
    case "cam":
      return "border-amber-400/45 bg-amber-500/20 text-amber-200";
    case "bd":
      return "border-sky-300/45 bg-sky-400/20 text-sky-100";
    case "web":
      return "border-emerald-300/40 bg-emerald-400/20 text-emerald-100";
    case "hd":
      return "border-white/25 bg-white/14 text-white";
    default:
      return "border-white/15 bg-white/10 text-white/75";
  }
}
