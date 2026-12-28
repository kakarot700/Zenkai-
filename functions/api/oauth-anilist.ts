// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function: /api/oauth-anilist
//
//  Edge parity with Vercel `api/oauth-anilist.ts`.
// ─────────────────────────────────────────────────────────────

import { edgeJson, edgePreflight, type EdgeContext } from "./_shared";
import {
  buildOAuthStatusPayload,
  exchangeOAuthToken,
  resolveOAuthConfig,
  type OAuthEnvLike,
  type OAuthExchangeRequest,
} from "../../src/server/oauthConfig";

export async function onRequest(context: EdgeContext): Promise<Response> {
  const { request, env } = context;

  if (request.method === "OPTIONS") {
    return edgePreflight(request, env, "GET, POST, OPTIONS");
  }

  const oauthEnv = (env ?? {}) as unknown as OAuthEnvLike;
  const url = new URL(request.url);

  if (request.method === "GET") {
    const action = url.searchParams.get("action");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const errorParam = url.searchParams.get("error");

    if (action === "status" || (!code && !errorParam)) {
      const config = resolveOAuthConfig("anilist", oauthEnv);
      return edgeJson(request, env, 200, buildOAuthStatusPayload(config), "no-store");
    }

    if (errorParam) {
      return edgeJson(request, env, 400, { ok: false, provider: "anilist", error: errorParam }, "no-store");
    }

    const redirectUri =
      url.searchParams.get("redirect_uri") ??
      oauthEnv.ANILIST_REDIRECT_URI ??
      `${url.origin}/api/oauth-anilist`;
    const result = await exchangeOAuthToken("anilist", oauthEnv, {
      code: code ?? undefined,
      redirectUri,
    });
    return edgeJson(request, env, result.status, { ...result.body, state: state ?? null }, "no-store");
  }

  if (request.method === "POST") {
    try {
      const parsed = (await request.json()) as unknown;
      const body: OAuthExchangeRequest =
        parsed && typeof parsed === "object" ? (parsed as OAuthExchangeRequest) : {};
      const result = await exchangeOAuthToken("anilist", oauthEnv, body);
      return edgeJson(request, env, result.status, result.body, "no-store");
    } catch {
      return edgeJson(
        request,
        env,
        400,
        { ok: false, provider: "anilist", error: "Invalid JSON body" },
        "no-store"
      );
    }
  }

  const res = edgeJson(request, env, 405, { ok: false, error: "Method not allowed" }, "no-store");
  res.headers.set("allow", "GET, POST, OPTIONS");
  return res;
}
