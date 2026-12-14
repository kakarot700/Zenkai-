// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function: Server-Side MP4 Episode Builder (/api/episode)
// ─────────────────────────────────────────────────────────────

import {
  edgeBaseHeaders,
  edgeFetchUpstream,
  edgeJson,
  edgePreflight,
  edgeTargetUrl,
  edgeUpstreamHeaders,
  type EdgeContext,
} from "./_shared";
import { saveEpisode, type TimeRange } from "../../src/lib/episodeDownload";
import { shiftVtt } from "../../src/lib/subtitles";

const SEGMENTS_IN_FLIGHT = 36;
const MAX_BYTES = 180 * 1024 * 1024;

const clamp = (raw: string | null): number | null => {
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
};

const disposition = (name: string): string => {
  const fallback =
    name.replace(/[^\x20-\x7e]/g, "").replace(/["\\\r\n]/g, "").trim() || "episode.mp4";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

const edgeFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const target = edgeTargetUrl(url);
  if (!target) throw new Error("Blocked non-public URL.");
  const extra = init?.headers as Record<string, string> | undefined;
  if (extra && Object.keys(extra).length) {
    return fetch(target.toString(), { ...init, redirect: "manual", headers: { ...edgeUpstreamHeaders(target), ...extra } });
  }
  return edgeFetchUpstream(target, { method: init?.method ?? "GET", signal: init?.signal });
};

export async function onRequest(context: EdgeContext): Promise<Response> {
  const { request, env } = context;
  if (request.method === "OPTIONS") {
    return edgePreflight(request, env, "GET, OPTIONS");
  }
  const headers = edgeBaseHeaders(request, env);

  if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("allow", "GET, OPTIONS");
    return new Response("Method not allowed", { status: 405, headers });
  }

  const url = new URL(request.url);
  if (url.searchParams.get("probe")) {
    return edgeJson(
      request,
      env,
      200,
      { ok: true, inFlight: SEGMENTS_IN_FLIGHT, maxBytes: MAX_BYTES, runtime: "cloudflare-pages" },
      "no-store"
    );
  }

  if (request.method === "HEAD") {
    headers.set("allow", "GET");
    headers.set("content-type", "text/plain; charset=utf-8");
    return new Response("HEAD is not supported: the length is only known after the file is built.", {
      status: 405,
      headers,
    });
  }

  let playlist = edgeTargetUrl(url.searchParams.get("u"));
  if (playlist?.pathname === "/api/media" && playlist.origin === url.origin) {
    playlist = edgeTargetUrl(playlist.searchParams.get("u"));
  }
  const isSupportedPlaylist = (u: URL): boolean =>
    /\.m3u8?(\?|$)/i.test(u.pathname) ||
    /\/master\.txt(\?|$)/i.test(u.pathname) ||
    (u.hostname.toLowerCase() === "kuroko.cc" && /^\/p\/[A-Za-z0-9_-]{12,}$/.test(u.pathname));

  if (!playlist || !isSupportedPlaylist(playlist)) {
    headers.set("content-type", "text/plain; charset=utf-8");
    return new Response("A media playlist URL (.m3u8) is required.", { status: 400, headers });
  }

  const from = clamp(url.searchParams.get("from"));
  const to = clamp(url.searchParams.get("to"));
  const range: TimeRange | null = from !== null && to !== null && to > from ? { start: from, end: to } : null;
  const subtitle = edgeTargetUrl(url.searchParams.get("sub"));
  const stem = (url.searchParams.get("name") ?? "Otaku episode").slice(0, 120);

  if (url.searchParams.get("only") === "vtt") {
    if (!subtitle) return new Response("A subtitle URL is required.", { status: 400, headers });
    try {
      const response = await edgeFetch(subtitle.toString());
      const text = shiftVtt(await response.text(), range?.start ?? 0);
      headers.set("content-type", "text/vtt; charset=utf-8");
      headers.set("content-disposition", disposition(`${stem}${range ? " - clip" : ""}.vtt`));
      headers.set("cache-control", "no-store");
      return new Response(text, { status: 200, headers });
    } catch {
      return new Response("Could not read that subtitle file.", { status: 502, headers });
    }
  }

  try {
    const built = await saveEpisode({
      embedUrl: "",
      mediaUrl: playlist.toString(),
      basename: stem,
      range,
      subtitleUrl: subtitle?.toString() ?? null,
      maxConcurrency: SEGMENTS_IN_FLIGHT,
      maxBytes: MAX_BYTES,
      onlyMp4: true,
      fetchImpl: edgeFetch,
    });
    const file = built.files[0];
    headers.set("content-type", file.blob.type || "video/mp4");
    headers.set("content-length", String(file.blob.size));
    headers.set("content-disposition", disposition(file.name));
    headers.set("cache-control", "no-store");
    headers.set("x-episode-container", built.container);
    headers.set("x-episode-height", built.height === null ? "unknown" : String(built.height));
    return new Response(file.blob.stream(), { status: 200, headers });
  } catch (problem) {
    headers.set("content-type", "text/plain; charset=utf-8");
    return new Response(
      `Could not build the episode: ${problem instanceof Error ? problem.message : "unknown"}`,
      { status: 502, headers }
    );
  }
}
