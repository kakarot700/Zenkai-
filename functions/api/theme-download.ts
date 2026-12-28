// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function: Full-Length OP/ED Song Downloader (/api/theme-download)
// ─────────────────────────────────────────────────────────────

import { edgeBaseHeaders, edgePreflight, type EdgeContext } from "./_shared";
import { audioContentDisposition, buildThemeAudio } from "../../src/lib/themeAudio";

export async function onRequest(context: EdgeContext): Promise<Response> {
  const { request, env } = context;
  if (request.method === "OPTIONS") {
    return edgePreflight(request, env, "GET, OPTIONS");
  }
  const headers = edgeBaseHeaders(request, env);

  if (request.method !== "GET") {
    headers.set("allow", "GET, OPTIONS");
    return new Response("Method not allowed", { status: 405, headers });
  }

  const url = new URL(request.url);
  const title = (url.searchParams.get("title") ?? "").trim().slice(0, 140);
  const artist = (url.searchParams.get("artist") ?? "").trim().slice(0, 100);
  const anime = (url.searchParams.get("anime") ?? "").trim().slice(0, 140);
  const inline = url.searchParams.get("inline") === "1";

  if (!title) {
    headers.set("content-type", "text/plain; charset=utf-8");
    return new Response("A song title is required.", { status: 400, headers });
  }

  // Serve directly from Cloudflare Edge Cache when warm!
  const cfCaches = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  const cacheKey = new Request(url.toString(), { method: "GET" });
  if (cfCaches) {
    try {
      const cached = await cfCaches.match(cacheKey);
      if (cached) return cached;
    } catch {
      // ignore outside CF runtime
    }
  }

  try {
    const timeoutSignal = AbortSignal.timeout(25_000);
    const combinedSignal =
      typeof AbortSignal.any === "function" && request.signal
        ? AbortSignal.any([request.signal, timeoutSignal])
        : request.signal ?? timeoutSignal;
    const built = await buildThemeAudio(
      { title, artist, anime },
      { signal: combinedSignal }
    );
    if (!built) {
      headers.set("content-type", "text/plain; charset=utf-8");
      return new Response("Full-length audio file could not be located for this track.", {
        status: 404,
        headers,
      });
    }

    headers.set("content-type", built.contentType);
    headers.set("content-length", String(built.bytes.byteLength));
    headers.set("content-disposition", audioContentDisposition(built.filename, inline));
    headers.set("cache-control", "public, max-age=3600, s-maxage=3600");

    const response = new Response(built.bytes as unknown as BodyInit, { status: 200, headers });
    if (cfCaches) {
      context.waitUntil?.(cfCaches.put(cacheKey, response.clone()).catch(() => undefined));
    }
    return response;
  } catch (error) {
    headers.set("content-type", "text/plain; charset=utf-8");
    return new Response(
      `Could not download theme audio: ${error instanceof Error ? error.message : "upstream error"}`,
      { status: 502, headers }
    );
  }
}
