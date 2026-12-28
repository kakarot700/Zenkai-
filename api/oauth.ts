// ─────────────────────────────────────────────────────────────
//  Vercel Serverless Endpoint: /api/oauth
//
//  Consolidated OAuth2 handler serving both:
//    - /api/oauth-anilist  (rewritten to /api/oauth?provider=anilist)
//    - /api/oauth-mal      (rewritten to /api/oauth?provider=mal)
//
//  Handles status checks (`GET ?action=status`), OAuth callback
//  queries (`GET ?code=...`), and token exchange / refresh (`POST`).
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import { corsFor, handleCorsPreflight } from "../src/server/guard.js";
import {
  buildOAuthStatusPayload,
  exchangeOAuthToken,
  resolveOAuthConfig,
  resolveRequestOrigin,
  type OAuthExchangeRequest,
  type OAuthProvider,
} from "../src/server/oauthConfig.js";

const MAX_BODY_BYTES = 8 * 1024;

function resolveProvider(url: URL): OAuthProvider | null {
  if (url.pathname === "/api/oauth-anilist") return "anilist";
  if (url.pathname === "/api/oauth-mal") return "mal";
  const raw = (url.searchParams.get("provider") ?? "").trim().toLowerCase();
  if (raw === "anilist" || raw === "mal") return raw;
  return null;
}

async function readJsonBody(req: IncomingMessage): Promise<OAuthExchangeRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        resolve(parsed && typeof parsed === "object" ? (parsed as OAuthExchangeRequest) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  if (handleCorsPreflight(req, res, "GET, POST, OPTIONS")) return;

  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store, max-age=0",
    "access-control-allow-origin": corsFor(req),
    vary: "Origin",
  };

  const origin = resolveRequestOrigin(req.headers);
  const url = new URL(req.url ?? "/api/oauth", origin);
  const provider = resolveProvider(url);

  if (!provider) {
    res.writeHead(400, headers);
    res.end(JSON.stringify({ ok: false, error: "Unsupported OAuth provider" }));
    return;
  }

  if (req.method === "GET") {
    const action = url.searchParams.get("action");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const codeVerifier = url.searchParams.get("code_verifier");
    const errorParam = url.searchParams.get("error");

    if (action === "status" || (!code && !errorParam)) {
      const config = resolveOAuthConfig(provider, process.env);
      res.writeHead(200, headers);
      res.end(JSON.stringify(buildOAuthStatusPayload(config)));
      return;
    }

    if (errorParam) {
      res.writeHead(400, headers);
      res.end(JSON.stringify({ ok: false, provider, error: errorParam }));
      return;
    }

    const envRedirect =
      provider === "anilist" ? process.env.ANILIST_REDIRECT_URI : process.env.MAL_REDIRECT_URI;
    const queryRedirect = url.searchParams.get("redirect_uri")?.trim();
    const redirectUri =
      queryRedirect ||
      envRedirect?.trim() ||
      `${url.origin}/api/oauth-${provider}`;
    const result = await exchangeOAuthToken(provider, process.env, {
      code: code ?? undefined,
      redirectUri,
      ...(provider === "mal" ? { codeVerifier: codeVerifier ?? undefined } : {}),
    });
    res.writeHead(result.status, headers);
    res.end(JSON.stringify({ ...result.body, state: state ?? null }));
    return;
  }

  if (req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const result = await exchangeOAuthToken(provider, process.env, body);
      res.writeHead(result.status, headers);
      res.end(JSON.stringify(result.body));
    } catch (err) {
      res.writeHead(400, headers);
      res.end(
        JSON.stringify({
          ok: false,
          provider,
          error: err instanceof Error ? err.message : "Invalid request payload",
        })
      );
    }
    return;
  }

  res.writeHead(405, { ...headers, allow: "GET, POST, OPTIONS" });
  res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
}
