// ─────────────────────────────────────────────────────────────
//  Shared OAuth Configuration & Token Exchange Helpers
//
//  Alias-free (`src/server/*`) so both Vercel Node functions
//  (`tsconfig.api.json` / NodeNext) and Cloudflare Pages Functions
//  (`functions/api/*`) share identical validation and token logic.
// ─────────────────────────────────────────────────────────────

export type OAuthProvider = "anilist" | "mal";

export interface OAuthEnvLike {
  ANILIST_CLIENT_ID?: string;
  ANILIST_CLIENT_SECRET?: string;
  ANILIST_REDIRECT_URI?: string;
  MAL_CLIENT_ID?: string;
  MAL_CLIENT_SECRET?: string;
  MAL_REDIRECT_URI?: string;
}

export interface OAuthProviderConfig {
  provider: OAuthProvider;
  configured: boolean;
  clientId: string;
  clientSecret: string;
  defaultRedirectUri: string | null;
  tokenUrl: string;
  missingVars: string[];
}

export interface OAuthExchangeRequest {
  code?: string;
  redirectUri?: string;
  codeVerifier?: string;
  refreshToken?: string;
  grantType?: "authorization_code" | "refresh_token";
}

export interface OAuthExchangeResult {
  status: number;
  body: Record<string, unknown>;
}

const ANILIST_TOKEN_URL = "https://anilist.co/api/v2/oauth/token";
const MAL_TOKEN_URL = "https://myanimelist.net/v1/oauth2/token";

function readTrimmed(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function firstHeaderValue(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return "";
  return raw.split(",")[0]?.trim() ?? "";
}

const VALID_HOST_RE = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;

/**
 * Derives the public request origin from proxy headers (`x-forwarded-proto`,
 * `x-forwarded-host`) or `host`, handling comma-separated proxy lists cleanly.
 * Only falls back to `https://localhost` when no valid host header is present.
 */
export function resolveRequestOrigin(
  headers?: Record<string, string | string[] | undefined>
): string {
  const host =
    firstHeaderValue(headers?.["x-forwarded-host"]) || firstHeaderValue(headers?.host);
  if (!host || !VALID_HOST_RE.test(host)) {
    return "https://localhost";
  }

  const rawProto = firstHeaderValue(headers?.["x-forwarded-proto"]).toLowerCase();
  const proto = rawProto === "http" || rawProto === "https" ? rawProto : "https";

  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return "https://localhost";
  }
}

export function resolveOAuthConfig(
  provider: OAuthProvider,
  env: OAuthEnvLike
): OAuthProviderConfig {
  if (provider === "anilist") {
    const clientId = readTrimmed(env.ANILIST_CLIENT_ID);
    const clientSecret = readTrimmed(env.ANILIST_CLIENT_SECRET);
    const defaultRedirectUri = readTrimmed(env.ANILIST_REDIRECT_URI) || null;
    const missingVars: string[] = [];
    if (!clientId) missingVars.push("ANILIST_CLIENT_ID");
    if (!clientSecret) missingVars.push("ANILIST_CLIENT_SECRET");
    return {
      provider,
      configured: missingVars.length === 0,
      clientId,
      clientSecret,
      defaultRedirectUri,
      tokenUrl: ANILIST_TOKEN_URL,
      missingVars,
    };
  }

  const clientId = readTrimmed(env.MAL_CLIENT_ID);
  const clientSecret = readTrimmed(env.MAL_CLIENT_SECRET);
  const defaultRedirectUri = readTrimmed(env.MAL_REDIRECT_URI) || null;
  const missingVars: string[] = [];
  if (!clientId) missingVars.push("MAL_CLIENT_ID");
  if (!clientSecret) missingVars.push("MAL_CLIENT_SECRET");
  return {
    provider,
    configured: missingVars.length === 0,
    clientId,
    clientSecret,
    defaultRedirectUri,
    tokenUrl: MAL_TOKEN_URL,
    missingVars,
  };
}

export function isValidOAuthRedirectUri(raw: string): boolean {
  if (!raw || raw.length > 512) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "capacitor:";
  } catch {
    return false;
  }
}

export function buildOAuthStatusPayload(config: OAuthProviderConfig): Record<string, unknown> {
  return {
    ok: true,
    provider: config.provider,
    configured: config.configured,
    clientId: config.configured ? config.clientId : null,
    missing: config.configured ? [] : config.missingVars,
  };
}

export async function exchangeOAuthToken(
  provider: OAuthProvider,
  env: OAuthEnvLike,
  input: OAuthExchangeRequest,
  fetchImpl: typeof fetch = fetch
): Promise<OAuthExchangeResult> {
  const config = resolveOAuthConfig(provider, env);
  if (!config.configured) {
    return {
      status: 503,
      body: {
        ok: false,
        provider,
        configured: false,
        error: `${provider === "anilist" ? "AniList" : "MyAnimeList"} OAuth is not configured on this server.`,
        missing: config.missingVars,
      },
    };
  }

  const grantType = input.grantType === "refresh_token" ? "refresh_token" : "authorization_code";
  const code = typeof input.code === "string" ? input.code.trim() : "";
  const refreshToken = typeof input.refreshToken === "string" ? input.refreshToken.trim() : "";
  const redirectUri =
    (typeof input.redirectUri === "string" ? input.redirectUri.trim() : "") ||
    config.defaultRedirectUri ||
    "";
  const codeVerifier = typeof input.codeVerifier === "string" ? input.codeVerifier.trim() : "";

  if (grantType === "authorization_code") {
    if (!code) {
      return {
        status: 400,
        body: { ok: false, provider, error: "Missing OAuth authorization code." },
      };
    }
    if (!redirectUri || !isValidOAuthRedirectUri(redirectUri)) {
      return {
        status: 400,
        body: { ok: false, provider, error: "Missing or invalid redirect_uri." },
      };
    }
    if (provider === "mal" && !codeVerifier) {
      return {
        status: 400,
        body: { ok: false, provider, error: "Missing PKCE code_verifier for MyAnimeList OAuth." },
      };
    }
  } else if (!refreshToken) {
    return {
      status: 400,
      body: { ok: false, provider, error: "Missing refresh_token." },
    };
  }

  try {
    let response: Response;
    if (provider === "anilist") {
      const payload: Record<string, string> = {
        grant_type: grantType,
        client_id: config.clientId,
        client_secret: config.clientSecret,
      };
      if (grantType === "authorization_code") {
        payload.redirect_uri = redirectUri;
        payload.code = code;
      } else {
        payload.refresh_token = refreshToken;
      }
      response = await fetchImpl(config.tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(payload),
      });
    } else {
      const form = new URLSearchParams();
      form.set("client_id", config.clientId);
      form.set("client_secret", config.clientSecret);
      form.set("grant_type", grantType);
      if (grantType === "authorization_code") {
        form.set("code", code);
        form.set("redirect_uri", redirectUri);
        form.set("code_verifier", codeVerifier);
      } else {
        form.set("refresh_token", refreshToken);
      }
      response = await fetchImpl(config.tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form.toString(),
      });
    }

    const rawText = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      const json = JSON.parse(rawText) as unknown;
      if (json && typeof json === "object") {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }

    if (!response.ok || typeof parsed.access_token !== "string") {
      const upstreamError =
        typeof parsed.message === "string"
          ? parsed.message
          : typeof parsed.error_description === "string"
            ? parsed.error_description
            : typeof parsed.error === "string"
              ? parsed.error
              : `OAuth token exchange failed (HTTP ${response.status}).`;
      return {
        status: response.status >= 400 && response.status < 600 ? response.status : 502,
        body: {
          ok: false,
          provider,
          error: upstreamError,
        },
      };
    }

    const expiresIn =
      typeof parsed.expires_in === "number" && Number.isFinite(parsed.expires_in)
        ? parsed.expires_in
        : 3600;

    return {
      status: 200,
      body: {
        ok: true,
        provider,
        accessToken: parsed.access_token,
        refreshToken: typeof parsed.refresh_token === "string" ? parsed.refresh_token : null,
        tokenType: typeof parsed.token_type === "string" ? parsed.token_type : "Bearer",
        expiresIn,
        expiresAt: Date.now() + expiresIn * 1000,
      },
    };
  } catch (err) {
    return {
      status: 502,
      body: {
        ok: false,
        provider,
        error: err instanceof Error && err.message ? err.message : "OAuth upstream network error.",
      },
    };
  }
}
