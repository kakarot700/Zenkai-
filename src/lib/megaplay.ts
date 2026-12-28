// ─────────────────────────────────────────────────────────────
//  Turning a MegaPlay embed into the file it is playing.
//
//  The embed page and its source endpoint both answer with
//  `Access-Control-Allow-Origin: *`, so the browser may read them
//  directly — no proxy, no download site, no login, no ad gate.
//
//  1. GET  <host>/stream/mal/<id>/<ep>/<lang>      → HTML, `data-id`
//  2. GET  <host>/videojs/stream/getSources?id=…   → { enc } or { sources }
//  3. AES-256-CBC decrypt `enc` with the key/IV the player's own
//     bundle carries (DOMAINS_ENC_KEY / DOMAINS_ENC_IV) → master.m3u8
//
//  Everything in `enc` is the player's own obfuscation; the key is in
//  its public JS, which is why this works at all.
// ─────────────────────────────────────────────────────────────

/**
 * The built-in fallback pair, if a deployment supplies one.
 *
 * These are a third party's obfuscation secret, so they are not in this repo.
 * `keysFromBundle()` reads the live pair out of the player's own JavaScript,
 * which is the route that survives a rotation; this is only the offline
 * backstop, and when it is absent a rotated key is reported as "not readable"
 * rather than guessed at. Set `VITE_MEGA_PLAY_KEY` / `VITE_MEGA_PLAY_IV` in the
 * build environment to restore the old behaviour.
 */
export const FALLBACK_KEY = (import.meta.env?.VITE_MEGA_PLAY_KEY ?? "").trim();
export const FALLBACK_IV = (import.meta.env?.VITE_MEGA_PLAY_IV ?? "").trim();

export interface ResolvedStream {
  /** HLS master playlist for the episode */
  playlist: string;
  /** subtitle files the player was given, with their labels */
  tracks: { url: string; label: string }[];
  /** optional WebVTT storyboard thumbnails track */
  thumbnails?: string | null;
  intro?: { start: number; end: number } | null;
  outro?: { start: number; end: number } | null;
}

const BUNDLE_KEY_TTL_MS = 30 * 60_000;
const bundleKeyCache = new Map<string, { pair: { key: string; iv: string }; at: number }>();

const bytes = (value: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(value);

export function dataIdFromEmbed(html: string): string | null {
  const player = html.match(/id=["']megaplay-player["'][^>]*data-id=["'](\d+)["']/i);
  if (player) return player[1];
  // Some builds put the attribute before the id.
  const loose = html.match(/data-id=["'](\d+)["'][^>]*id=["']megaplay-player["']/i);
  if (loose) return loose[1];
  const any = html.match(/data-id=["'](\d+)["']/i);
  return any ? any[1] : null;
}

/** URL-safe base64 (what the player emits) → bytes. */
export function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const normalised = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalised + "=".repeat((4 - (normalised.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

/** The player zero-pads a short passphrase into a 32-byte AES key. */
export function padKey(secret: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(32);
  out.set(bytes(secret).subarray(0, 32));
  return out;
}

/** `DOMAINS_ENC_KEY="…"` / `DOMAINS_ENC_IV="…"` out of the player bundle.
 *  The IV contains an apostrophe, so the match must follow the opening quote
 *  rather than stop at the first quote character of either kind. */
export function keysFromBundle(js: string): { key: string; iv: string } | null {
  const read = (name: string): string | null => {
    const match = js.match(new RegExp(`${name}\\s*=\\s*(["'])((?:(?!\\1).)*)\\1`));
    return match ? match[2] : null;
  };
  const key = read("DOMAINS_ENC_KEY");
  const iv = read("DOMAINS_ENC_IV");
  return key && iv ? { key, iv } : null;
}

async function decrypt(enc: string, key: string, iv: string): Promise<unknown> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("This browser can't decrypt the player's source.");
  const cryptoKey = await subtle.importKey("raw", padKey(key), { name: "AES-CBC" }, false, ["decrypt"]);
  const plain = await subtle.decrypt(
    { name: "AES-CBC", iv: bytes(iv).slice(0, 16) },
    cryptoKey,
    base64UrlToBytes(enc)
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

function skipSpanFrom(value: unknown): { start: number; end: number } | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const start = Number(record.start);
  const end = Number(record.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || end <= start || end > 86_400) return null;
  return { start, end };
}

/**
 * Every pair worth trying, in order: the ones the caller supplied (tests, and
 * a deployment that prefers its own), then the bundle's live pair (cached per
 * origin for 30 minutes when using the default fetcher), then the configured
 * fallback if there is one.
 */
async function secrets(
  origin: string,
  fetcher: typeof fetch,
  extra: { key: string; iv: string }[] = [],
  bundleUrl?: string,
  signal?: AbortSignal,
  allowCache = true,
  forceRefresh = false
): Promise<{ key: string; iv: string }[]> {
  const found: { key: string; iv: string }[] = extra.filter((pair) => pair.key && pair.iv);
  const cacheKey = bundleUrl ?? `${origin}/lib/app.main.js`;
  const cached = allowCache && !forceRefresh ? bundleKeyCache.get(cacheKey) : undefined;
  if (cached && Date.now() - cached.at < BUNDLE_KEY_TTL_MS) {
    found.push(cached.pair);
  } else {
    try {
      const response = await fetcher(cacheKey, { credentials: "omit", signal });
      if (response.ok) {
        const parsed = keysFromBundle(await response.text());
        if (parsed) {
          if (allowCache) bundleKeyCache.set(cacheKey, { pair: parsed, at: Date.now() });
          found.push(parsed);
        }
      }
    } catch {
      /* the bundle is a nicety; a configured fallback pair may still open it */
    }
  }
  if (FALLBACK_KEY && FALLBACK_IV) found.push({ key: FALLBACK_KEY, iv: FALLBACK_IV });
  return found;
}

function playlistFrom(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, any>;
  const sources = record.sources ?? record.source ?? record;
  const first = Array.isArray(sources) ? sources[0] : sources;
  const file = first?.file ?? first?.url ?? record.file;
  return typeof file === "string" && /^https?:\/\//i.test(file) ? file : null;
}

export interface ResolveOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** extra key pairs to try before the bundle's, in order */
  keys?: { key: string; iv: string }[];
  /** where the player's bundle lives, when a test or a mirror needs another path */
  bundleUrl?: string;
  /** explicitly enable/disable the 30-min per-origin bundle key cache */
  cacheKeys?: boolean;
}

export async function resolveStream(
  embedUrl: string,
  options: ResolveOptions = {}
): Promise<ResolvedStream | null> {
  const fetcher = options.fetchImpl ?? fetch;
  const allowCache = options.cacheKeys ?? !options.fetchImpl;
  const origin = new URL(embedUrl).origin;

  const page = await fetcher(embedUrl, { signal: options.signal, credentials: "omit" });
  if (!page.ok) return null;
  const dataId = dataIdFromEmbed(await page.text());
  if (!dataId) return null;

  for (const path of ["/videojs/stream/getSources", "/stream/getSources"]) {
    try {
      const response = await fetcher(`${origin}${path}?id=${dataId}`, {
        signal: options.signal,
        credentials: "omit",
        headers: { "x-requested-with": "XMLHttpRequest" },
      });
      if (!response.ok) continue;
      const payload = (await response.json()) as Record<string, any>;
      const intro = skipSpanFrom(payload.intro);
      const outro = skipSpanFrom(payload.outro);

      const direct = playlistFrom(payload);
      if (direct) {
        const { tracks, thumbnails } = trackList(payload);
        return {
          playlist: direct,
          tracks,
          ...(thumbnails ? { thumbnails } : {}),
          ...(intro ? { intro } : {}),
          ...(outro ? { outro } : {}),
        };
      }

      if (typeof payload.enc === "string") {
        for (const refresh of [false, true]) {
          if (refresh && !allowCache) break;
          const pairs = await secrets(
            origin,
            fetcher,
            options.keys,
            options.bundleUrl,
            options.signal,
            allowCache,
            refresh
          );
          for (const pair of pairs) {
            try {
              const decrypted = await decrypt(payload.enc, pair.key, pair.iv);
              const playlist = playlistFrom(decrypted);
              if (playlist) {
                const decObj = (decrypted && typeof decrypted === "object" ? decrypted : {}) as Record<string, unknown>;
                const finalIntro = intro ?? skipSpanFrom(decObj.intro);
                const finalOutro = outro ?? skipSpanFrom(decObj.outro);
                const parsedTracks = trackList(payload);
                const decTracks = trackList(decObj);
                const tracks = parsedTracks.tracks.length ? parsedTracks.tracks : decTracks.tracks;
                const thumbnails = parsedTracks.thumbnails ?? decTracks.thumbnails;
                return {
                  playlist,
                  tracks,
                  ...(thumbnails ? { thumbnails } : {}),
                  ...(finalIntro ? { intro: finalIntro } : {}),
                  ...(finalOutro ? { outro: finalOutro } : {}),
                };
              }
            } catch {
              /* wrong pair — try next or refresh on rotation */
            }
          }
        }
      }
    } catch {
      if (options.signal?.aborted) return null;
    }
  }
  return null;
}

function httpsUrl(value: unknown): string | null {
  return typeof value === "string" && /^https:\/\//i.test(value.trim()) ? value.trim() : null;
}

function trackList(payload: Record<string, any>): {
  tracks: { url: string; label: string }[];
  thumbnails: string | null;
} {
  let thumbnails = httpsUrl(payload.thumbnails);
  const raw = payload.tracks;
  if (!Array.isArray(raw)) return { tracks: [], thumbnails };
  const tracks: { url: string; label: string }[] = [];
  for (const track of raw) {
    if (typeof track?.file !== "string" || !track.file) continue;
    const kind = typeof track.kind === "string" ? track.kind.trim().toLowerCase() : "";
    if (kind === "thumbnails") {
      if (!thumbnails) thumbnails = httpsUrl(track.file);
      continue;
    }
    if (kind === "chapters") continue;
    tracks.push({
      url: track.file as string,
      label: typeof track.label === "string" && track.label ? track.label : "Subtitles",
    });
  }
  return { tracks, thumbnails };
}
