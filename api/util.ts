// ─────────────────────────────────────────────────────────────
//  Vercel Serverless Endpoint: /api/util
//
//  Consolidated utility router serving both:
//    - /api/dict/jisho   (rewritten to /api/util?route=jisho)
//    - /api/discussion   (rewritten to /api/util?route=discussion)
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DISCUSSION_CACHE_CONTROL,
  fetchEpisodeDiscussionPulse,
  parseEpisodeNumber,
  sanitizeDiscussionTitle,
} from "../src/server/discussion.js";
import { corsFor, handleCorsPreflight } from "../src/server/guard.js";
import {
  checkJishoRateLimit,
  JISHO_CACHE_CONTROL,
  queryJishoUpstream,
  sanitizeJishoKeyword,
} from "../src/server/jishoProxy.js";

type UtilRoute = "jisho" | "discussion";

function resolveUtilRoute(url: URL): UtilRoute | null {
  if (url.pathname === "/api/dict/jisho") return "jisho";
  if (url.pathname === "/api/discussion") return "discussion";
  const raw = (url.searchParams.get("route") ?? "").trim().toLowerCase();
  if (raw === "jisho" || raw === "discussion") return raw;
  return null;
}

function extractClientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

async function handleJisho(
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl: URL,
  baseHeaders: Record<string, string>
): Promise<void> {
  if (req.method === "HEAD") {
    res.writeHead(200, { ...baseHeaders, "cache-control": JISHO_CACHE_CONTROL });
    res.end();
    return;
  }

  if (req.method && req.method !== "GET") {
    res.writeHead(405, { ...baseHeaders, allow: "GET, HEAD, OPTIONS", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  const keyword = sanitizeJishoKeyword(
    parsedUrl.searchParams.get("keyword") ?? parsedUrl.searchParams.get("q")
  );
  if (!keyword) {
    res.writeHead(400, { ...baseHeaders, "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Missing required query parameter: keyword" }));
    return;
  }

  const ip = extractClientIp(req);
  if (!checkJishoRateLimit(ip)) {
    res.writeHead(429, { ...baseHeaders, "cache-control": "no-store", "retry-after": "30" });
    res.end(
      JSON.stringify({
        keyword,
        entries: [],
        rateLimited: true,
        degraded: true,
        notice: "Rate limit exceeded. Please wait briefly before looking up more terms.",
      })
    );
    return;
  }

  const result = await queryJishoUpstream(keyword);
  const cacheHeader =
    !result.degraded && !result.rateLimited && result.entries.length > 0
      ? JISHO_CACHE_CONTROL
      : "no-store";

  res.writeHead(result.rateLimited ? 429 : 200, {
    ...baseHeaders,
    "cache-control": cacheHeader,
  });
  res.end(JSON.stringify(result));
}

async function handleDiscussion(
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl: URL,
  baseHeaders: Record<string, string>
): Promise<void> {
  if (req.method === "HEAD") {
    res.writeHead(200, { ...baseHeaders, "cache-control": DISCUSSION_CACHE_CONTROL });
    res.end();
    return;
  }

  if (req.method && req.method !== "GET") {
    res.writeHead(405, { ...baseHeaders, allow: "GET, HEAD, OPTIONS", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  const title = sanitizeDiscussionTitle(parsedUrl.searchParams.get("title"));
  const episode = parseEpisodeNumber(parsedUrl.searchParams.get("ep"));
  const rawMal = Number(parsedUrl.searchParams.get("malId") ?? "");
  const rawAnilist = Number(parsedUrl.searchParams.get("anilistId") ?? "");
  const malId = Number.isFinite(rawMal) && rawMal > 0 ? Math.floor(rawMal) : null;
  const anilistId = Number.isFinite(rawAnilist) && rawAnilist > 0 ? Math.floor(rawAnilist) : null;

  if (!title) {
    res.writeHead(400, { ...baseHeaders, "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Missing required query parameter: title" }));
    return;
  }

  const payload = await fetchEpisodeDiscussionPulse({
    title,
    episode,
    malId,
    anilistId,
  });

  res.writeHead(200, {
    ...baseHeaders,
    "cache-control": payload.degraded ? "public, max-age=60, s-maxage=120" : DISCUSSION_CACHE_CONTROL,
  });
  res.end(JSON.stringify(payload));
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  if (handleCorsPreflight(req, res, "GET, HEAD, OPTIONS")) return;

  const baseHeaders: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": corsFor(req),
    vary: "Origin",
    "x-content-type-options": "nosniff",
  };

  const parsedUrl = new URL(req.url ?? "/api/util", "https://zenkai.local");
  const route = resolveUtilRoute(parsedUrl);

  if (route === "jisho") {
    await handleJisho(req, res, parsedUrl, baseHeaders);
    return;
  }

  if (route === "discussion") {
    await handleDiscussion(req, res, parsedUrl, baseHeaders);
    return;
  }

  res.writeHead(400, { ...baseHeaders, "cache-control": "no-store" });
  res.end(JSON.stringify({ error: "Unsupported utility route" }));
}
