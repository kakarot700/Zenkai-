// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function: /api/android-release
//
//  Edge-native mirror of /api/android-release.ts resolving the
//  latest sideloadable Zenkai Android APK + 1-click ?download=1.
// ─────────────────────────────────────────────────────────────

import { edgeBaseHeaders, edgeJson, type EdgeContext, type EdgeEnv } from "./_shared";

interface EdgeReleaseEnv extends EdgeEnv {
  GITHUB_REPO?: string;
  ANDROID_APK_URL?: string;
}

const DEFAULT_REPO = "kakarot700/Ani-web";
const TRUSTED_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "raw.githubusercontent.com",
]);

function isTrustedHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    if (TRUSTED_HOSTS.has(host)) return true;
    for (const h of TRUSTED_HOSTS) {
      if (host.endsWith(`.${h}`)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function onRequest(context: EdgeContext & { env: EdgeReleaseEnv }): Promise<Response> {
  const { request, env } = context;
  const headers = edgeBaseHeaders(request, env);

  if (request.method === "OPTIONS") {
    headers.set("access-control-allow-methods", "GET, HEAD, OPTIONS");
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return edgeJson(request, env, 405, { ok: false, error: "Method not allowed" });
  }

  const repoRaw = (env?.GITHUB_REPO || DEFAULT_REPO).trim();
  const safeRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoRaw) ? repoRaw : DEFAULT_REPO;
  const envApk = env?.ANDROID_APK_URL;
  const hasEnv = isTrustedHttpsUrl(envApk);

  let release = {
    ok: true as const,
    versionName: "1.1.0",
    versionCode: 2,
    apkFileName: "zenkai-latest.apk",
    apkUrl: hasEnv
      ? envApk
      : `https://github.com/${safeRepo}/releases/latest/download/zenkai-latest.apk`,
    downloadUrl: "/api/android-release?download=1",
    releasePageUrl: `https://github.com/${safeRepo}/releases/latest`,
    minAndroid: "7.0+",
    sizeBytes: null as number | null,
    publishedAt: null as string | null,
    notes: [
      "Built-in non-Play-Store in-app self-updater with live progress",
      "All 10 server families play directly inside Zenkai Own Player",
      "Picture-in-Picture, native DownloadManager, and WebView ad shield",
    ],
    source: (hasEnv ? "env" : "manifest") as "github" | "env" | "manifest",
  };

  if (!hasEnv) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const ghRes = await fetch(`https://api.github.com/repos/${safeRepo}/releases/latest`, {
        signal: controller.signal,
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "Zenkai-Release-Resolver/1.1",
        },
      }).finally(() => clearTimeout(timer));

      if (ghRes.ok) {
        const json = (await ghRes.json()) as {
          tag_name?: string;
          name?: string;
          body?: string;
          html_url?: string;
          published_at?: string;
          assets?: Array<{ name?: string; size?: number; browser_download_url?: string }>;
        };
        const apkAsset = (json.assets ?? []).find(
          (a) => typeof a.name === "string" && a.name.toLowerCase().endsWith(".apk")
        );
        const verMatch = `${json.name ?? ""} ${json.tag_name ?? ""}`.match(/v?(\d+\.\d+(?:\.\d+)?)/i);
        const codeMatch = `${json.name ?? ""} ${json.body ?? ""}`.match(/build\s+(\d+)/i);
        if (apkAsset?.browser_download_url && isTrustedHttpsUrl(apkAsset.browser_download_url)) {
          release = {
            ...release,
            versionName: verMatch?.[1] || release.versionName,
            versionCode: codeMatch ? Number(codeMatch[1]) : release.versionCode,
            apkFileName:
              apkAsset.name && /^[\w.-]+\.apk$/i.test(apkAsset.name)
                ? apkAsset.name
                : release.apkFileName,
            apkUrl: apkAsset.browser_download_url,
            releasePageUrl:
              json.html_url && isTrustedHttpsUrl(json.html_url)
                ? json.html_url
                : release.releasePageUrl,
            sizeBytes: typeof apkAsset.size === "number" && apkAsset.size > 0 ? apkAsset.size : null,
            publishedAt: typeof json.published_at === "string" ? json.published_at : null,
            source: "github",
          };
        }
      }
    } catch {
      // Fall back to manifest defaults
    }
  }

  const url = new URL(request.url);
  if (url.searchParams.get("download") === "1") {
    if (!isTrustedHttpsUrl(release.apkUrl)) {
      return edgeJson(request, env, 502, { ok: false, error: "Invalid release download URL" });
    }
    headers.set("location", release.apkUrl);
    headers.set("cache-control", "no-store");
    return new Response(null, { status: 302, headers });
  }

  return edgeJson(request, env, 200, release, "public, max-age=180, stale-while-revalidate=300");
}
