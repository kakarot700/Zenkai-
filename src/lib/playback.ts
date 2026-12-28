import type { StreamLang } from "@/server/stream";

export function trackEpisodes(values: string[] | number[]) {
  return [...new Set(values.map(Number).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
}

// Prefer the requested episode, or the last available one before it (e.g.
// when switching to a dub that is several episodes behind the sub).
export function availableEpisode(episodes: number[], requested: number): number | null {
  return episodes.filter((n) => n <= requested).pop() ?? episodes[0] ?? null;
}

export function availableLanguage(episodes: Record<StreamLang, string[]> | undefined, requested: string | null): StreamLang {
  const lang = requested === "dub" ? "dub" : "sub";
  const other = lang === "sub" ? "dub" : "sub";
  return episodes && !episodes[lang].length && episodes[other].length ? other : lang;
}

// Recognise provider event envelopes; a frame load / ready / zero timestamp
// is not evidence that the user watched anything.
export function playerSignal(payload: unknown): "alive" | "played" | "ended" | "error" | null {
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload); } catch { return null; }
  }
  if (!payload || typeof payload !== "object") return null;
  const outer = payload as Record<string, unknown>;
  const inner = outer.type === "PLAYER_EVENT" ? outer.data : outer;
  if (!inner || typeof inner !== "object") return null;
  const data = inner as Record<string, unknown>;
  const event = data.event === "player" ? data.player : data.event ?? data.type;
  switch (event) {
    case "error": case "play_error": return "error";
    case "ended": case "end": case "complete": case "episodeEnd": return "ended";
    case "play": case "playing": return "played";
    case "time": case "timeupdate": case "progress": {
      const position = Number(data.currentTime ?? data.time ?? data.position);
      return Number.isFinite(position) && position > 0 ? "played" : "alive";
    }
    case "ready": case "loadedmetadata": case "pause": return "alive";
    default: return null;
  }
}

/**
 * Validate whether a media URL is safe and playable in `<video>` / `hls.js`.
 * Permits `https:`, `blob:` (Offline Vault / OPFS / BYOS), Capacitor local file URIs
 * (`capacitor://`, `https://localhost/_capacitor_file_/`, `http://localhost/_capacitor_file_/`),
 * and local `http:` (`localhost`, `127.0.0.1`, `[::1]`, LAN IPv4), while strictly
 * blocking `javascript:`, `data:`, `vbscript:`, and malformed URIs.
 */
export function isPlayableMediaUrl(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;

  // Reject dangerous or non-media schemes explicitly
  if (/^(?:javascript|data|vbscript|about|file):/i.test(trimmed)) {
    return false;
  }

  if (/^blob:/i.test(trimmed)) {
    // Allow standard browser & Capacitor blob URLs (blob:https://..., blob:http://localhost..., blob:capacitor://..., blob:null/...)
    return /^blob:(?:https?:\/\/|capacitor:\/\/|null\/)/i.test(trimmed);
  }

  if (/^capacitor:\/\//i.test(trimmed)) {
    return trimmed.length > "capacitor://".length;
  }

  if (/^https:\/\//i.test(trimmed)) {
    return trimmed.length > "https://".length;
  }

  if (/^http:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      if (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "[::1]" ||
        host === "::1" ||
        /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host) ||
        parsed.pathname.startsWith("/_capacitor_file_/")
      ) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  return false;
}

