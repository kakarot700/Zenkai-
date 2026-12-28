// ─────────────────────────────────────────────────────────────
//  A liveness endpoint, and an honest one.
//
//  There was no health route at all: an uptime monitor had nothing to watch,
//  and "is the deployment up?" was answered by loading the home page and
//  looking at it. That is a slow, expensive, and ambiguous probe — the page can
//  render while every relay is down, and the relays are the part that breaks.
//
//  The important decision here is what this route does *not* do: it does not
//  call nineteen streaming servers. A health check that depends on somebody
//  else's uptime reports an outage that is not yours, several times an hour,
//  and is wrong the moment they rate-limit you. It answers a different, sharper
//  question: can this instance serve, and what is it configured to do?
//
//    · `ok`     the function booted and its own machinery works
//    · `config` the relay policy, without leaking it — counts, not origins
//
//  External reachability belongs in the in-app System panel, which probes on
//  demand and can show a degradation the way a status code cannot.
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  corsFor,
  DEFAULT_RELAY_RATE_LIMIT,
  handleCorsPreflight,
  RELAY_ORIGINS,
} from "../src/server/guard.js";

/** The relay budget, reported without its raw value. */
const LIMIT = Number(process.env.RELAY_RATE_LIMIT ?? DEFAULT_RELAY_RATE_LIMIT);

/** Uploads a function is allowed to write; mirrors the cap in `episode.ts`. */
const MAX_BYTES_LABEL = "200 MB";

interface HealthBody {
  ok: boolean;
  service: "otaku-api";
  uptimeSeconds: number;
  now: string;
  checks: {
    /** The process is here and running this code — if it were not, no reply. */
    runtime: { ok: true };
    /** Origins beyond the deployment's own that may call the relays. */
    relayOrigins: { ok: true; configured: number; extra: number };
    /** The per-caller budget, so a monitor can notice a misconfiguration. */
    rateLimit: { ok: boolean; perMinute: number };
  };
  limits: { maxDurationSeconds: number; maxBytes: string };
}

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  if (handleCorsPreflight(req, res, "GET, HEAD, OPTIONS")) return;

  const headers = {
    "content-type": "application/json; charset=utf-8",
    // A cached health answer is a lie with a timestamp on it.
    "cache-control": "no-store, max-age=0",
    "access-control-allow-origin": corsFor(req),
    vary: "Origin",
  };

  // Uptime monitors routinely use HEAD to avoid pulling a body.
  if (req.method === "HEAD") {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  if (req.method && req.method !== "GET") {
    res.writeHead(405, { ...headers, allow: "GET, HEAD" });
    res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
    return;
  }

  const body: HealthBody = {
    ok: true,
    service: "otaku-api",
    uptimeSeconds: Math.round(process.uptime?.() ?? 0),
    now: new Date().toISOString(),
    checks: {
      runtime: { ok: true },
      relayOrigins: { ok: true, configured: RELAY_ORIGINS.length + 1, extra: RELAY_ORIGINS.length },
      rateLimit: { ok: Number.isFinite(LIMIT) && LIMIT > 0, perMinute: LIMIT },
    },
    limits: { maxDurationSeconds: 300, maxBytes: MAX_BYTES_LABEL },
  };

  // A non-finite or zero budget silently blocks every relay call, which looks
  // exactly like "the streams stopped working". Report it as degraded.
  const healthy = body.checks.rateLimit.ok;
  res.writeHead(healthy ? 200 : 503, headers);
  res.end(JSON.stringify(healthy ? body : { ...body, ok: false }));
}
