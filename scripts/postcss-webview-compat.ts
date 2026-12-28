import type { AtRule, Declaration, Plugin, Root, Rule } from "postcss";
import postcss from "postcss";

type Rgba = [number, number, number, number];

const NAMED_COLORS: Record<string, Rgba> = {
  white: [255, 255, 255, 1],
  black: [0, 0, 0, 1],
  transparent: [0, 0, 0, 0],
};

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function linearToSrgbByte(value: number): number {
  const clamped = clamp01(value);
  const gamma =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(clamp01(gamma) * 255);
}

function formatSrgb([r, g, b, a]: Rgba): string {
  const rr = Math.max(0, Math.min(255, Math.round(r)));
  const gg = Math.max(0, Math.min(255, Math.round(g)));
  const bb = Math.max(0, Math.min(255, Math.round(b)));
  if (a >= 0.999) {
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    return `#${hex(rr)}${hex(gg)}${hex(bb)}`;
  }
  const alpha = Number(clamp01(a).toFixed(4));
  return `rgba(${rr}, ${gg}, ${bb}, ${alpha})`;
}

function parseAlpha(raw?: string): number {
  if (!raw) return 1;
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    const n = parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(n) ? clamp01(n / 100) : 1;
  }
  const n = parseFloat(trimmed);
  return Number.isFinite(n) ? clamp01(n) : 1;
}

function parseAngleDeg(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none") return 0;
  if (trimmed.endsWith("rad")) return (parseFloat(trimmed) * 180) / Math.PI;
  if (trimmed.endsWith("turn")) return parseFloat(trimmed) * 360;
  if (trimmed.endsWith("grad")) return parseFloat(trimmed) * 0.9;
  return parseFloat(trimmed);
}

function oklabComponentsToSrgb(L: number, a: number, b: number, alpha: number): Rgba {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [linearToSrgbByte(rLin), linearToSrgbByte(gLin), linearToSrgbByte(bLin), alpha];
}

export function convertOklchOrOklabToSrgb(value: string): string {
  return value.replace(/\b(oklch|oklab)\(([^)]+)\)/gi, (match, fn: string, body: string) => {
    const [channelsPart, alphaPart] = body.split("/");
    const parts = channelsPart.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 3) return match;

    const lRaw = parts[0];
    const L = lRaw.endsWith("%") ? parseFloat(lRaw) / 100 : parseFloat(lRaw);
    const alpha = parseAlpha(alphaPart);

    if (fn.toLowerCase() === "oklch") {
      const C = parts[1].endsWith("%") ? (parseFloat(parts[1]) / 100) * 0.4 : parseFloat(parts[1]);
      const H = (parseAngleDeg(parts[2]) * Math.PI) / 180;
      if (!Number.isFinite(L) || !Number.isFinite(C) || !Number.isFinite(H)) return match;
      return formatSrgb(oklabComponentsToSrgb(L, C * Math.cos(H), C * Math.sin(H), alpha));
    }

    const a = parts[1].endsWith("%") ? (parseFloat(parts[1]) / 100) * 0.4 : parseFloat(parts[1]);
    const b = parts[2].endsWith("%") ? (parseFloat(parts[2]) / 100) * 0.4 : parseFloat(parts[2]);
    if (!Number.isFinite(L) || !Number.isFinite(a) || !Number.isFinite(b)) return match;
    return formatSrgb(oklabComponentsToSrgb(L, a, b, alpha));
  });
}

function parseColor(raw: string, colorMap: Map<string, Rgba>): Rgba | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower in NAMED_COLORS) return NAMED_COLORS[lower];

  const varMatch = /^var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,\s*([^)]+))?\s*\)$/.exec(trimmed);
  if (varMatch) {
    const resolved = colorMap.get(varMatch[1]);
    if (resolved) return resolved;
    if (varMatch[2]) return parseColor(varMatch[2], colorMap);
    return null;
  }

  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return [r, g, b, a];
    }
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return [r, g, b, a];
  }

  const rgbMatch =
    /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.%]+))?\s*\)$/i.exec(
      trimmed
    );
  if (rgbMatch) {
    return [
      Number(rgbMatch[1]),
      Number(rgbMatch[2]),
      Number(rgbMatch[3]),
      parseAlpha(rgbMatch[4]),
    ];
  }

  return null;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const result: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote: string | null = null;
  let start = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depthParen += 1;
    } else if (ch === ")") {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === "[") {
      depthBracket += 1;
    } else if (ch === "]") {
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (depthParen === 0 && depthBracket === 0 && ch === delimiter) {
      result.push(input.slice(start, i));
      start = i + 1;
    }
  }
  result.push(input.slice(start));
  return result;
}

function splitCssValues(value: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let current = "";
  let quote: string | null = null;

  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < value.length) {
        i += 1;
        current += value[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "(") {
      depth += 1;
      current += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      current += ch;
      if (depth === 0 && i + 1 < value.length && !/\s/.test(value[i + 1])) {
        // Tailwind v4 minifies `var(--tw-translate-x)var(--tw-translate-y)` with no space.
        tokens.push(current.trim());
        current = "";
      }
    } else if (depth === 0 && /\s/.test(ch)) {
      if (current.trim()) {
        tokens.push(current.trim());
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.trim()) tokens.push(current.trim());
  return tokens;
}

function expandSingleSelector(selector: string): string[] {
  const match = /:(is|where)\(/.exec(selector);
  if (!match || match.index === undefined) return [selector];

  const start = match.index;
  const openParen = start + match[0].length - 1;
  let depth = 0;
  let quote: string | null = null;
  let closeParen = -1;

  for (let i = openParen; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote) {
      if (ch === "\\" && i + 1 < selector.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < selector.length) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        closeParen = i;
        break;
      }
    }
  }

  if (closeParen === -1) return [selector];

  const prefix = selector.slice(0, start);
  const inner = selector.slice(openParen + 1, closeParen);
  const suffix = selector.slice(closeParen + 1);
  const branches = splitTopLevel(inner, ",")
    .map((part) => part.trim())
    .filter(Boolean);

  if (branches.length === 0) return [selector];

  const expanded: string[] = [];
  for (const branch of branches) {
    const combined = `${prefix}${branch}${suffix}`;
    for (const next of expandSingleSelector(combined)) {
      expanded.push(next);
    }
  }
  return expanded;
}

export function expandIsWhereSelectors(selectorList: string): string {
  if (!/:(?:is|where)\(/.test(selectorList)) return selectorList;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of splitTopLevel(selectorList, ",")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    for (const expanded of expandSingleSelector(trimmed)) {
      const normalized = expanded.trim();
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
  }
  return out.join(", ");
}

function resolveColorMixFallback(value: string, colorMap: Map<string, Rgba>): string | null {
  const match = /color-mix\(\s*in\s+[a-z0-9-]+\s*,\s*([^,]+?)\s*,\s*([^)]+?)\s*\)/i.exec(value);
  if (!match) return null;

  const partA = match[1].trim();
  const partB = match[2].trim();

  const parseMixArg = (arg: string): { color: string; pct: number | null } => {
    const m = /^(.+?)\s*([0-9.]+)%$/.exec(arg.trim());
    if (m) return { color: m[1].trim(), pct: parseFloat(m[2]) };
    return { color: arg.trim(), pct: null };
  };

  const a = parseMixArg(partA);
  const b = parseMixArg(partB);

  let colorExpr: string | null = null;
  let pct = 100;
  if (b.color.toLowerCase() === "transparent") {
    colorExpr = a.color;
    pct = a.pct ?? (b.pct !== null ? 100 - b.pct : 50);
  } else if (a.color.toLowerCase() === "transparent") {
    colorExpr = b.color;
    pct = b.pct ?? (a.pct !== null ? 100 - a.pct : 50);
  } else {
    return null;
  }

  if (colorExpr.toLowerCase() === "currentcolor") {
    return "currentcolor";
  }

  const rgba = parseColor(colorExpr, colorMap);
  if (!rgba) return null;

  const mixedAlpha = clamp01(rgba[3] * (pct / 100));
  return formatSrgb([rgba[0], rgba[1], rgba[2], mixedAlpha]);
}

function addVarFallback(token: string, fallback: string): string {
  return token.replace(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g, `var($1, ${fallback})`);
}

function normalizeScaleToken(token: string, ruleVars: Map<string, string>): string {
  let candidate = token.trim();
  const simpleVar = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*\)$/.exec(candidate);
  if (simpleVar && ruleVars.has(simpleVar[1])) {
    candidate = ruleVars.get(simpleVar[1])!.trim();
  }
  const pctMatch = /^(-?(?:\d+\.?\d*|\.\d+))%$/.exec(candidate);
  if (pctMatch) {
    const num = parseFloat(pctMatch[1]) / 100;
    if (Number.isFinite(num)) return String(Number(num.toFixed(6)));
  }
  return addVarFallback(candidate, "1");
}

function buildTranslateFunction(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "none") return null;
  const parts = splitCssValues(trimmed).map((t) => addVarFallback(t, "0"));
  if (parts.length === 0) return null;
  return parts.length === 1
    ? `translate(${parts[0]})`
    : `translate(${parts[0]}, ${parts[1]})`;
}

function buildScaleFunction(value: string, ruleVars: Map<string, string>): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "none") return null;
  const parts = splitCssValues(trimmed).map((t) => normalizeScaleToken(t, ruleVars));
  if (parts.length === 0) return null;
  if (parts.length === 1) return `scale(${parts[0]})`;
  if (parts.length === 2) {
    return parts[0] === parts[1] ? `scale(${parts[0]})` : `scale(${parts[0]}, ${parts[1]})`;
  }
  return `scale3d(${parts[0]}, ${parts[1]}, ${parts[2]})`;
}

function buildRotateFunction(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "none") return null;
  const parts = splitCssValues(trimmed).map((t) => addVarFallback(t, "0deg"));
  if (parts.length === 0) return null;
  if (parts.length === 1) return `rotate(${parts[0]})`;
  if (parts.length === 2) {
    const axis = parts[0].toLowerCase();
    if (axis === "x") return `rotateX(${parts[1]})`;
    if (axis === "y") return `rotateY(${parts[1]})`;
    if (axis === "z") return `rotateZ(${parts[1]})`;
    return `rotate(${parts[1]})`;
  }
  if (parts.length === 4) {
    return `rotate3d(${parts[0]}, ${parts[1]}, ${parts[2]}, ${parts[3]})`;
  }
  return `rotate(${parts[0]})`;
}

const MATH_FN_RE = /\b(min|max|clamp)\(/i;
const VIEWPORT_UNIT_RE = /(\d+(?:\.\d+)?)(?:d|s|l)(vh|vw)\b/g;

function hasTopLevelArithmetic(expr: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      if (ch === "\\" && i + 1 < expr.length) i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && (ch === "+" || ch === "-" || ch === "*" || ch === "/")) {
      const prev = expr[i - 1] ?? "";
      const next = expr[i + 1] ?? "";
      if (/\s/.test(prev) && /\s/.test(next)) return true;
    }
  }
  return false;
}

function toStandaloneMathFallback(expr: string): string {
  const cleaned = expr.trim().replace(VIEWPORT_UNIT_RE, "$1$2");
  if (!cleaned) return cleaned;
  if (!/^calc\(/i.test(cleaned) && hasTopLevelArithmetic(cleaned)) {
    return `calc(${cleaned})`;
  }
  return cleaned;
}

export function resolveMathFunctionFallback(value: string): string | null {
  if (!MATH_FN_RE.test(value)) return null;

  let out = "";
  let i = 0;
  while (i < value.length) {
    const rest = value.slice(i);
    const match = MATH_FN_RE.exec(rest);
    if (!match || match.index === undefined) {
      out += rest;
      break;
    }
    const fnStart = i + match.index;
    const fnName = match[1].toLowerCase();
    const openParen = fnStart + match[0].length - 1;
    let depth = 0;
    let quote: string | null = null;
    let closeParen = -1;

    for (let j = openParen; j < value.length; j += 1) {
      const ch = value[j];
      if (quote) {
        if (ch === "\\" && j + 1 < value.length) j += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          closeParen = j;
          break;
        }
      }
    }

    if (closeParen === -1) return null;

    out += value.slice(i, fnStart);
    const inner = value.slice(openParen + 1, closeParen);
    const rawArgs = splitTopLevel(inner, ",")
      .map((arg) => arg.trim())
      .filter(Boolean)
      .map((arg) => resolveMathFunctionFallback(arg) ?? arg);

    if (rawArgs.length === 0) return null;

    let chosen: string;
    if (fnName === "clamp" && rawArgs.length >= 3) {
      const preferred = rawArgs[1];
      chosen =
        !/\benv\(/i.test(preferred)
          ? preferred
          : (rawArgs.find((a) => !/\benv\(/i.test(a)) ?? rawArgs[0]);
    } else {
      const noEnv = rawArgs.filter((a) => !/\benv\(/i.test(a));
      const pool = noEnv.length > 0 ? noEnv : rawArgs;
      chosen = pool.find((a) => !hasTopLevelArithmetic(a)) ?? pool[0];
    }

    out += toStandaloneMathFallback(chosen);
    i = closeParen + 1;
  }

  const normalized = out.replace(VIEWPORT_UNIT_RE, "$1$2").replace(CQI_UNIT_RE, "$1vw").trim();
  if (!normalized || MATH_FN_RE.test(normalized) || CQI_UNIT_RE.test(normalized)) return null;
  return normalized;
}

const CQI_UNIT_RE = /(\d+(?:\.\d+)?)cqi\b/gi;

function parseAspectRatioPaddingBottom(raw: string, varMap: Map<string, string>): string | null {
  let expr = raw.trim();
  if (!expr) return null;

  const varMatch = /^var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,\s*([^)]+))?\s*\)$/.exec(expr);
  if (varMatch) {
    const resolved = varMap.get(varMatch[1]) ?? varMatch[2];
    if (!resolved) return null;
    expr = resolved.trim();
  }

  const lower = expr.toLowerCase();
  if (
    lower === "auto" ||
    lower === "inherit" ||
    lower === "initial" ||
    lower === "unset" ||
    lower === "revert"
  ) {
    return null;
  }

  expr = expr.replace(/\bauto\b/gi, "").trim();
  const ratioMatch = /^(\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?))?$/.exec(expr);
  if (!ratioMatch) return null;

  const width = parseFloat(ratioMatch[1]);
  const height = ratioMatch[2] ? parseFloat(ratioMatch[2]) : 1;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }

  const pct = Number(((height / width) * 100).toFixed(4));
  return `${pct}%`;
}

function hasFollowingSupports(node: Rule | AtRule, substring: string): boolean {
  let cursor = node.next();
  while (cursor && cursor.type === "atrule" && cursor.name === "supports") {
    if (cursor.params.includes(substring)) return true;
    cursor = cursor.next();
  }
  return false;
}

const CONTAINER_RANGE_OP_RE = /[<>]=?|=/;
const CONTAINER_LOGICAL_SIZE_RE = /\b(?:(?:min|max)-)?(?:inline|block)-size\b/i;

function normalizeContainerFeatureName(feature: string): string {
  const lower = feature.trim().toLowerCase();
  switch (lower) {
    case "inline-size":
      return "width";
    case "block-size":
      return "height";
    case "min-inline-size":
      return "min-width";
    case "max-inline-size":
      return "max-width";
    case "min-block-size":
      return "min-height";
    case "max-block-size":
      return "max-height";
    default:
      return lower;
  }
}

function flipRangeOperator(op: string): string {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    default:
      return op;
  }
}

function adjustStrictLength(rawValue: string, direction: 1 | -1): string {
  const match = /^(-?\d+(?:\.\d+)?)(px|rem|em|vw|vh|%)$/i.exec(rawValue.trim());
  if (!match) return rawValue.trim();
  const num = parseFloat(match[1]);
  const unit = match[2];
  if (!Number.isFinite(num)) return rawValue.trim();
  const epsilon = unit.toLowerCase() === "px" ? 0.02 : 0.001;
  const adjusted = Number((num + direction * epsilon).toFixed(4));
  return `${adjusted}${unit}`;
}

function formatLegacyMediaRange(feature: string, op: string, rawValue: string): string {
  const normalizedFeature = normalizeContainerFeatureName(feature);
  const value = rawValue.trim();
  if (op === ">=") return `min-${normalizedFeature}: ${value}`;
  if (op === "<=") return `max-${normalizedFeature}: ${value}`;
  if (op === ">") return `min-${normalizedFeature}: ${adjustStrictLength(value, 1)}`;
  if (op === "<") return `max-${normalizedFeature}: ${adjustStrictLength(value, -1)}`;
  return `${normalizedFeature}: ${value}`;
}

function convertContainerFeatureExpr(inner: string): string {
  const trimmed = inner.trim();

  // 3-part interval range: e.g. `400px <= width <= 800px`
  const intervalMatch =
    /^([^\s<>]+)\s*(<=|>=|<|>)\s*(width|height|inline-size|block-size|aspect-ratio)\s*(<=|>=|<|>)\s*([^\s<>]+)$/i.exec(
      trimmed
    );
  if (intervalMatch) {
    const [, lowVal, op1, feature, op2, highVal] = intervalMatch;
    const left = formatLegacyMediaRange(feature, flipRangeOperator(op1), lowVal);
    const right = formatLegacyMediaRange(feature, op2, highVal);
    return `(${left}) and (${right})`;
  }

  // Standard 2-part range: e.g. `width >= 520px`, `inline-size <= 40rem`
  const standardMatch =
    /^(width|height|inline-size|block-size|aspect-ratio)\s*(<=|>=|<|>|=)\s*(.+)$/i.exec(trimmed);
  if (standardMatch) {
    const [, feature, op, value] = standardMatch;
    return `(${formatLegacyMediaRange(feature, op, value)})`;
  }

  // Reversed 2-part range: e.g. `520px <= width`
  const reversedMatch =
    /^(.+?)\s*(<=|>=|<|>|=)\s*(width|height|inline-size|block-size|aspect-ratio)$/i.exec(trimmed);
  if (reversedMatch) {
    const [, value, op, feature] = reversedMatch;
    return `(${formatLegacyMediaRange(feature, flipRangeOperator(op), value)})`;
  }

  // Legacy colon syntax: normalize `inline-size` / `block-size` features to `width` / `height`
  const colonMatch = /^([a-z-]+)\s*:\s*(.+)$/i.exec(trimmed);
  if (colonMatch) {
    const [, feature, value] = colonMatch;
    return `(${normalizeContainerFeatureName(feature)}: ${value.trim()})`;
  }

  return `(${normalizeContainerFeatureName(trimmed)})`;
}

function convertContainerParamsToMediaParams(rawParams: string): string | null {
  let params = rawParams.trim();
  if (!params) return null;

  // Non-size container queries (style(), scroll-state()) cannot be represented as @media queries.
  if (/\b(?:style|scroll-state)\s*\(/i.test(params)) return null;

  // Strip optional leading container name (any custom-ident other than boolean keyword `not`).
  const namedMatch = /^([a-zA-Z_-][a-zA-Z0-9_-]*)\s+(.+)$/.exec(params);
  if (namedMatch && namedMatch[1].toLowerCase() !== "not") {
    params = namedMatch[2].trim();
  }

  // Convert each parenthesized feature expression to legacy Media Queries Level 3 syntax.
  params = params.replace(/\(([^()]+)\)/g, (_match, inner: string) =>
    convertContainerFeatureExpr(inner)
  );

  // Media Queries Level 3 requires a media type after leading `not`.
  if (/^not\s*\(/i.test(params)) {
    params = params.replace(/^not\s*\(/i, "not all and (");
  }

  params = params.replace(/\s+/g, " ").trim();
  if (!params) return null;
  if (CONTAINER_RANGE_OP_RE.test(params) || CONTAINER_LOGICAL_SIZE_RE.test(params)) {
    return null;
  }
  return params;
}

function flattenLayers(root: Root): void {
  let found = true;
  while (found) {
    found = false;
    root.walkAtRules("layer", (atRule: AtRule) => {
      found = true;
      if (!atRule.nodes || atRule.nodes.length === 0) {
        atRule.remove();
      } else {
        atRule.replaceWith(atRule.nodes);
      }
    });
  }
}

/**
 * PostCSS compatibility pass that runs after `@tailwindcss/vite` so older
 * Android 7+ WebViews (Chrome 64+) receive flattened cascade rules and static
 * fallbacks for modern CSS while modern browsers keep full Tailwind v4 output.
 */
export function webviewCompatPostcss(): Plugin {
  return {
    postcssPlugin: "zenkai-webview-compat",
    OnceExit(root: Root) {
      // 1. Flatten @layer blocks in cascade order (Chrome <99 drops @layer).
      flattenLayers(root);

      // 2. Expand :is() and :where() selectors (Chrome <88 drops rules with :is/:where).
      root.walkRules((rule: Rule) => {
        if (/:(?:is|where)\(/.test(rule.selector)) {
          rule.selector = expandIsWhereSelectors(rule.selector);
        }
      });

      // 3. Downgrade oklch()/oklab() to sRGB fallbacks.
      // Custom properties must NOT be overwritten unconditionally with oklch()
      // because older WebViews accept any token string in `--*` and then fail
      // when `var(--*)` is substituted. Guard the oklch() upgrade in @supports.
      const oklchSupportsQueue: Array<{
        rule: Rule;
        decls: Array<{ prop: string; value: string }>;
      }> = [];

      root.walkRules((rule: Rule) => {
        const inOklchSupports =
          rule.parent?.type === "atrule" &&
          (rule.parent as AtRule).name === "supports" &&
          /okl(?:ch|ab)\(/i.test((rule.parent as AtRule).params);
        if (inOklchSupports) return;

        const customUpgrades: Array<{ prop: string; value: string }> = [];

        rule.walkDecls((decl: Declaration) => {
          if (!/\bokl(?:ch|ab)\(/i.test(decl.value)) return;
          const srgbValue = convertOklchOrOklabToSrgb(decl.value);
          if (srgbValue === decl.value) return;

          if (decl.prop.startsWith("--")) {
            customUpgrades.push({ prop: decl.prop, value: decl.value });
            decl.value = srgbValue;
          } else {
            const prev = decl.prev();
            const hasFallback =
              prev?.type === "decl" &&
              prev.prop === decl.prop &&
              !/\bokl(?:ch|ab)\(/i.test(prev.value);
            if (!hasFallback) {
              decl.cloneBefore({ value: srgbValue });
            }
          }
        });

        if (customUpgrades.length > 0) {
          oklchSupportsQueue.push({ rule, decls: customUpgrades });
        }
      });

      for (const { rule, decls } of oklchSupportsQueue) {
        const supports = postcss.atRule({
          name: "supports",
          params: "(color: oklch(0% 0 0))",
        });
        const upgradeRule = postcss.rule({ selector: rule.selector });
        for (const item of decls) {
          upgradeRule.append(postcss.decl(item));
        }
        supports.append(upgradeRule);
        rule.after(supports);
      }

      // Collect resolved :root / :host custom property colors and raw values.
      const colorMap = new Map<string, Rgba>();
      const rawVarMap = new Map<string, string>();
      root.walkRules((rule: Rule) => {
        if (!/(?:^|,)\s*(?::root|:host)\b/.test(rule.selector)) return;
        if (rule.parent?.type === "atrule" && (rule.parent as AtRule).name === "supports") return;
        rule.walkDecls((decl: Declaration) => {
          if (!decl.prop.startsWith("--")) return;
          rawVarMap.set(decl.prop, decl.value.trim());
          const parsed = parseColor(decl.value, colorMap);
          if (parsed) colorMap.set(decl.prop, parsed);
        });
      });

      // 4. Ensure static fallbacks exist for color-mix() (Chrome <111).
      root.walkDecls((decl: Declaration) => {
        if (!decl.value.includes("color-mix(")) return;
        const fallback = resolveColorMixFallback(decl.value, colorMap);
        const parentRule = decl.parent;
        if (!parentRule || parentRule.type !== "rule") return;

        const grandParent = parentRule.parent;
        const inColorMixSupports =
          grandParent?.type === "atrule" &&
          grandParent.name === "supports" &&
          grandParent.params.includes("color-mix(");

        if (inColorMixSupports) {
          const prevNode = grandParent.prev();
          if (prevNode?.type === "rule" && prevNode.selector === parentRule.selector) {
            const matchingDecls = (prevNode.nodes ?? []).filter(
              (n): n is Declaration => n.type === "decl" && n.prop === decl.prop
            );
            if (matchingDecls.length > 0) {
              const hasStaticFallback = matchingDecls.some(
                (d) => !/^var\(/i.test(d.value.trim()) && !d.value.includes("color-mix(")
              );
              for (const existing of matchingDecls) {
                if (/^var\(/i.test(existing.value.trim())) {
                  if (hasStaticFallback) {
                    existing.remove();
                  } else if (fallback) {
                    existing.value = fallback;
                  }
                }
              }
              return;
            }
          }
          if (fallback) {
            const fallbackRule = postcss.rule({ selector: parentRule.selector });
            fallbackRule.append(postcss.decl({ prop: decl.prop, value: fallback }));
            grandParent.before(fallbackRule);
          }
          return;
        }

        const prev = decl.prev();
        const hasFallback =
          prev?.type === "decl" &&
          prev.prop === decl.prop &&
          !prev.value.includes("color-mix(");
        if (!hasFallback && fallback) {
          decl.cloneBefore({ value: fallback });
        }
      });

      // 5. Expand inset and logical margin/padding shorthands to physical directions (Chrome <87).
      root.walkDecls((decl: Declaration) => {
        const prop = decl.prop;
        if (
          prop !== "inset" &&
          prop !== "inset-inline" &&
          prop !== "inset-block" &&
          prop !== "margin-inline" &&
          prop !== "margin-block" &&
          prop !== "padding-inline" &&
          prop !== "padding-block"
        ) {
          return;
        }
        const parts = splitCssValues(decl.value);
        if (parts.length === 0) return;

        const pairs: Array<[string, string]> = [];
        if (prop === "inset") {
          const [t, r = t, b = t, l = r] = parts;
          pairs.push(["top", t], ["right", r], ["bottom", b], ["left", l]);
        } else if (prop === "inset-inline") {
          const [l, r = l] = parts;
          pairs.push(["left", l], ["right", r]);
        } else if (prop === "inset-block") {
          const [t, b = t] = parts;
          pairs.push(["top", t], ["bottom", b]);
        } else if (prop === "margin-inline") {
          const [l, r = l] = parts;
          pairs.push(["margin-left", l], ["margin-right", r]);
        } else if (prop === "margin-block") {
          const [t, b = t] = parts;
          pairs.push(["margin-top", t], ["margin-bottom", b]);
        } else if (prop === "padding-inline") {
          const [l, r = l] = parts;
          pairs.push(["padding-left", l], ["padding-right", r]);
        } else {
          const [t, b = t] = parts;
          pairs.push(["padding-top", t], ["padding-bottom", b]);
        }

        for (const [nextProp, value] of pairs) {
          decl.cloneBefore({ prop: nextProp, value });
        }
        decl.remove();
      });

      // 6. Emit @supports not (translate: 0) / (scale: 1) / (rotate: 0deg) transform fallbacks
      //    for standalone individual transform properties (Chrome <104 / Safari <14.1),
      //    composing with any sibling translate/rotate/scale/transform declarations so one
      //    fallback never clobbers another.
      const transformFallbackQueue: Array<{
        rule: Rule;
        conditions: string[];
        transformValue: string;
      }> = [];

      root.walkRules((rule: Rule) => {
        const parentAtRule = rule.parent?.type === "atrule" ? (rule.parent as AtRule) : null;
        if (parentAtRule?.name === "supports" && /^\s*not\s*\(/.test(parentAtRule.params)) {
          return;
        }

        const ruleVars = new Map<string, string>();
        let translateVal: string | null = null;
        let rotateVal: string | null = null;
        let scaleVal: string | null = null;
        let existingTransform: string | null = null;

        rule.each((node) => {
          if (node.type !== "decl") return;
          if (node.prop.startsWith("--")) {
            ruleVars.set(node.prop, node.value);
          } else if (node.prop === "translate") {
            translateVal = node.value;
          } else if (node.prop === "rotate") {
            rotateVal = node.value;
          } else if (node.prop === "scale") {
            scaleVal = node.value;
          } else if (node.prop === "transform") {
            const trimmed = node.value.trim();
            existingTransform = trimmed && trimmed !== "none" ? trimmed : null;
          }
        });

        const translateFn = translateVal ? buildTranslateFunction(translateVal) : null;
        const rotateFn = rotateVal ? buildRotateFunction(rotateVal) : null;
        const scaleFn = scaleVal ? buildScaleFunction(scaleVal, ruleVars) : null;

        if (!translateFn && !rotateFn && !scaleFn) return;

        const composed = [translateFn, rotateFn, scaleFn, existingTransform]
          .filter(Boolean)
          .join(" ");
        if (!composed) return;

        const conditions: string[] = [];
        if (translateFn) conditions.push("not (translate: 0)");
        if (scaleFn) conditions.push("not (scale: 1)");
        if (rotateFn) conditions.push("not (rotate: 0deg)");

        transformFallbackQueue.push({ rule, conditions, transformValue: composed });
      });

      for (const { rule, conditions, transformValue } of transformFallbackQueue) {
        let anchor: Rule | AtRule = rule;
        for (const params of conditions) {
          const supports = postcss.atRule({ name: "supports", params });
          const fallbackRule = postcss.rule({ selector: rule.selector });
          fallbackRule.append(postcss.decl({ prop: "transform", value: transformValue }));
          supports.append(fallbackRule);
          anchor.after(supports);
          anchor = supports;
        }
      }

      // 6b. Emit @supports not (aspect-ratio: 1 / 1) padding-bottom fallback for aspect-ratio (Chrome <88).
      const aspectRatioFallbacks: Array<{ rule: Rule; paddingBottom: string }> = [];
      root.walkDecls((decl: Declaration) => {
        if (decl.prop !== "aspect-ratio") return;
        const parentRule = decl.parent;
        if (!parentRule || parentRule.type !== "rule") return;
        const grandParent = parentRule.parent;
        if (
          grandParent?.type === "atrule" &&
          grandParent.name === "supports" &&
          grandParent.params.includes("aspect-ratio")
        ) {
          return;
        }
        if (hasFollowingSupports(parentRule, "not (aspect-ratio:")) return;

        const paddingBottom = parseAspectRatioPaddingBottom(decl.value, rawVarMap);
        if (!paddingBottom) return;
        aspectRatioFallbacks.push({ rule: parentRule, paddingBottom });
      });

      for (const { rule, paddingBottom } of aspectRatioFallbacks) {
        const supports = postcss.atRule({
          name: "supports",
          params: "not (aspect-ratio: 1 / 1)",
        });
        const fallbackRule = postcss.rule({ selector: rule.selector });
        fallbackRule.append(postcss.decl({ prop: "padding-bottom", value: paddingBottom }));
        supports.append(fallbackRule);
        rule.after(supports);
      }

      // 7. Emit vh/vw fallbacks before dvh/svh/lvh/dvw/svw/lvw declarations (Chrome <108).
      const viewportUnitRe = /(\d+(?:\.\d+)?)(?:d|s|l)(vh|vw)\b/g;
      root.walkDecls((decl: Declaration) => {
        if (!viewportUnitRe.test(decl.value)) return;
        viewportUnitRe.lastIndex = 0;

        const prev = decl.prev();
        const hasFallback =
          prev?.type === "decl" &&
          prev.prop === decl.prop &&
          !viewportUnitRe.test(prev.value);
        viewportUnitRe.lastIndex = 0;

        if (!hasFallback) {
          const fallbackValue = decl.value.replace(viewportUnitRe, "$1$2");
          decl.cloneBefore({ value: fallbackValue });
        }
      });

      // 8. Emit static preceding fallbacks for min()/max()/clamp() (Chrome <79) and cqi (Chrome <105).
      root.walkDecls((decl: Declaration) => {
        if (decl.prop.startsWith("--")) return;
        CQI_UNIT_RE.lastIndex = 0;
        const hasMath = MATH_FN_RE.test(decl.value);
        const hasCqi = CQI_UNIT_RE.test(decl.value);
        CQI_UNIT_RE.lastIndex = 0;
        if (!hasMath && !hasCqi) return;

        let cursor = decl.prev();
        let firstUnsafeDecl = decl;
        while (cursor?.type === "decl" && cursor.prop === decl.prop) {
          CQI_UNIT_RE.lastIndex = 0;
          const prevUnsafe = MATH_FN_RE.test(cursor.value) || CQI_UNIT_RE.test(cursor.value);
          CQI_UNIT_RE.lastIndex = 0;
          if (!prevUnsafe) {
            return;
          }
          firstUnsafeDecl = cursor;
          cursor = cursor.prev();
        }

        const fallbackValue = hasMath
          ? resolveMathFunctionFallback(firstUnsafeDecl.value)
          : firstUnsafeDecl.value.replace(CQI_UNIT_RE, "$1vw");
        CQI_UNIT_RE.lastIndex = 0;
        if (fallbackValue && fallbackValue !== firstUnsafeDecl.value) {
          firstUnsafeDecl.cloneBefore({ value: fallbackValue });
        }
      });

      // 9. Emit @supports not (container-type: inline-size) { @media (...) { ... } }
      //    fallbacks for @container blocks (Chrome <105 / Safari <16).
      //    Runs last so cloned rules already include all earlier WebView compat transforms.
      const containerFallbackQueue: Array<{ atRule: AtRule; mediaParams: string }> = [];
      root.walkAtRules("container", (atRule: AtRule) => {
        if (!atRule.nodes || atRule.nodes.length === 0) return;
        const parent = atRule.parent;
        if (
          parent?.type === "atrule" &&
          (parent as AtRule).name === "supports" &&
          (parent as AtRule).params.includes("container-type")
        ) {
          return;
        }
        if (hasFollowingSupports(atRule, "not (container-type:")) return;

        const mediaParams = convertContainerParamsToMediaParams(atRule.params);
        if (!mediaParams) return;
        containerFallbackQueue.push({ atRule, mediaParams });
      });

      for (const { atRule, mediaParams } of containerFallbackQueue) {
        const supports = postcss.atRule({
          name: "supports",
          params: "not (container-type: inline-size)",
        });
        const media = postcss.atRule({
          name: "media",
          params: mediaParams,
        });
        for (const child of atRule.nodes ?? []) {
          media.append(child.clone());
        }
        supports.append(media);
        atRule.after(supports);
      }
    },
  };
}

webviewCompatPostcss.postcss = true;
