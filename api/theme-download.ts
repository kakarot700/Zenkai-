// ─────────────────────────────────────────────────────────────
//  Full-Length Anime Theme Song Downloader (/api/theme-download)
//
//  Downloads or streams any anime Opening (OP), Ending (ED), or OST as a
//  complete 3–5 minute studio-quality progressive `.m4a` (or `.mp3`) audio
//  file directly from allowlisted audio CDNs — zero external converter sites,
//  zero ads, zero 30-second previews!
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import { corsFor, rateLimit } from "../src/server/guard.js";
import { audioContentDisposition, buildThemeAudio } from "../src/lib/themeAudio.js";

export const config = { maxDuration: 60 };

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const cors = corsFor(req);
  res.setHeader("access-control-allow-origin", cors);
  res.setHeader("x-content-type-options", "nosniff");
  if (cors !== "*") res.setHeader("vary", "origin");

  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("allow", "GET");
    res.end("Method not allowed");
    return;
  }

  const budget = rateLimit(req);
  if (!budget.allowed) {
    res.statusCode = 429;
    res.setHeader("retry-after", String(budget.retryAfterSeconds));
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("Too many theme download requests; try again in a moment.");
    return;
  }

  const url = new URL(req.url ?? "/", "https://local.invalid");
  const title = (url.searchParams.get("title") ?? "").trim().slice(0, 140);
  const artist = (url.searchParams.get("artist") ?? "").trim().slice(0, 100);
  const anime = (url.searchParams.get("anime") ?? "").trim().slice(0, 140);
  const inline = url.searchParams.get("inline") === "1";

  if (!title) {
    res.statusCode = 400;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("A song title is required.");
    return;
  }

  const signal = AbortSignal.timeout(25_000);
  try {
    const built = await buildThemeAudio({ title, artist, anime }, { signal });
    if (!built) {
      res.statusCode = 404;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("Full-length audio file could not be located for this track.");
      return;
    }

    res.statusCode = 200;
    res.setHeader("content-type", built.contentType);
    res.setHeader("content-length", String(built.bytes.byteLength));
    res.setHeader("content-disposition", audioContentDisposition(built.filename, inline));
    res.setHeader("accept-ranges", "none");
    res.setHeader("cache-control", "public, max-age=3600, s-maxage=3600");
    res.end(Buffer.from(built.bytes));
  } catch (error) {
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(
      `Could not download theme audio: ${error instanceof Error ? error.message : "upstream error"}`
    );
  }
}
