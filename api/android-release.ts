// ─────────────────────────────────────────────────────────────
//  /api/android-release — Latest sideloadable Zenkai Android APK
//
//  Resolves the newest non-Play-Store APK from GitHub Releases (or
//  ANDROID_APK_URL env override), caches metadata for 5 minutes, and
//  supports ?download=1 for a direct 1-click APK download redirect.
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import { corsFor } from "../src/server/guard.js";

interface ReleasePayload {
  ok: true;
  versionName: string;
  versionCode: number;
  apkFileName: string;
  apkUrl: string;
  downloadUrl: string;
  releasePageUrl: string;
  minAndroid: string;
  sizeBytes: number | null;
  publishedAt: string | null;
  notes: string[];
  source: "github" | "env" | "manifest";
}

const DEFAULT_REPO = "kakarot700/Ani-web";
const CACHE_TTL_MS = 5 * 60 * 1000;
const TRUSTED_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "raw.githubusercontent.com",
]);

let cachedRelease: { at: number; data: ReleasePayload } | null = null;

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

function defaultRelease(repo: string): ReleasePayload {
  const safeRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : DEFAULT_REPO;
  const envApk = process.env.ANDROID_APK_URL;
  const hasEnv = isTrustedHttpsUrl(envApk);
  return {
    ok: true,
    versionName: "1.1.0",
    versionCode: 2,
    apkFileName: "zenkai-latest.apk",
    apkUrl: hasEnv
      ? envApk
      : `https://github.com/${safeRepo}/releases/latest/download/zenkai-latest.apk`,
    downloadUrl: "/api/android-release?download=1",
    releasePageUrl: `https://github.com/${safeRepo}/releases/latest`,
    minAndroid: "7.0+",
    sizeBytes: null,
    publishedAt: null,
    notes: [
      "Built-in non-Play-Store in-app self-updater with live progress",
      "All 10 server families play directly inside Zenkai Own Player",
      "Picture-in-Picture, native DownloadManager, and WebView ad shield",
    ],
    source: hasEnv ? "env" : "manifest",
  };
}

function parseVersionFromText(text: string): { versionName?: string; versionCode?: number } {
  const verMatch = text.match(/v?(\d+\.\d+(?:\.\d+)?)/i);
  const codeMatch = text.match(/build\s+(\d+)|versionCode["'\s:]+(\d+)/i);
  return {
    versionName: verMatch?.[1],
    versionCode: codeMatch ? Number(codeMatch[1] ?? codeMatch[2]) : undefined,
  };
}

async function resolveLatestRelease(): Promise<ReleasePayload> {
  const repo = (process.env.GITHUB_REPO || DEFAULT_REPO).trim();
  const safeRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : DEFAULT_REPO;
  const fallback = defaultRelease(safeRepo);

  if (fallback.source === "env") return fallback;

  if (cachedRelease && Date.now() - cachedRelease.at < CACHE_TTL_MS) {
    return cachedRelease.data;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(`https://api.github.com/repos/${safeRepo}/releases/latest`, {
      signal: controller.signal,
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "Zenkai-Release-Resolver/1.1",
      },
    }).finally(() => clearTimeout(timer));

    if (!res.ok) return fallback;
    const json = (await res.json()) as {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      assets?: Array<{
        name?: string;
        size?: number;
        browser_download_url?: string;
      }>;
    };

    const assets = Array.isArray(json.assets) ? json.assets : [];
    const apkAsset = assets.find(
      (a) => typeof a.name === "string" && a.name.toLowerCase().endsWith(".apk")
    );
    const manifestAsset = assets.find((a) => a.name === "android-release.json");

    let manifestData: Record<string, unknown> | null = null;
    if (manifestAsset?.browser_download_url && isTrustedHttpsUrl(manifestAsset.browser_download_url)) {
      try {
        const mController = new AbortController();
        const mTimer = setTimeout(() => mController.abort(), 3000);
        const mRes = await fetch(manifestAsset.browser_download_url, {
          signal: mController.signal,
          headers: { "user-agent": "Zenkai-Release-Resolver/1.1" },
        }).finally(() => clearTimeout(mTimer));
        if (mRes.ok) {
          manifestData = (await mRes.json()) as Record<string, unknown>;
        }
      } catch {
        // Optional manifest asset
      }
    }

    const parsedTitle = parseVersionFromText(`${json.name ?? ""} ${json.tag_name ?? ""}`);
    const versionName =
      (typeof manifestData?.versionName === "string" && manifestData.versionName.trim()) ||
      parsedTitle.versionName ||
      fallback.versionName;
    const versionCode =
      (typeof manifestData?.versionCode === "number" && manifestData.versionCode > 0
        ? Math.floor(manifestData.versionCode)
        : undefined) ||
      parsedTitle.versionCode ||
      fallback.versionCode;

    const candidateApkUrl =
      (apkAsset?.browser_download_url && isTrustedHttpsUrl(apkAsset.browser_download_url)
        ? apkAsset.browser_download_url
        : null) ||
      (typeof manifestData?.apkUrl === "string" && isTrustedHttpsUrl(manifestData.apkUrl)
        ? manifestData.apkUrl
        : null) ||
      fallback.apkUrl;

    const notes =
      Array.isArray(manifestData?.notes) && manifestData.notes.length > 0
        ? manifestData.notes.filter((n): n is string => typeof n === "string").slice(0, 6)
        : typeof json.body === "string" && json.body.trim()
          ? json.body
              .split(/\r?\n/)
              .map((line) => line.replace(/^[-*•]\s*/, "").trim())
              .filter(Boolean)
              .slice(0, 5)
          : fallback.notes;

    const payload: ReleasePayload = {
      ok: true,
      versionName,
      versionCode,
      apkFileName:
        apkAsset?.name && /^[\w.-]+\.apk$/i.test(apkAsset.name)
          ? apkAsset.name
          : "zenkai-latest.apk",
      apkUrl: candidateApkUrl,
      downloadUrl: "/api/android-release?download=1",
      releasePageUrl:
        typeof json.html_url === "string" && isTrustedHttpsUrl(json.html_url)
          ? json.html_url
          : fallback.releasePageUrl,
      minAndroid: "7.0+",
      sizeBytes: typeof apkAsset?.size === "number" && apkAsset.size > 0 ? apkAsset.size : null,
      publishedAt: typeof json.published_at === "string" ? json.published_at : null,
      notes,
      source: "github",
    };

    cachedRelease = { at: Date.now(), data: payload };
    return payload;
  } catch {
    return fallback;
  }
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const cors = corsFor(req);
  const baseHeaders: Record<string, string> = {
    "access-control-allow-origin": cors,
    "x-content-type-options": "nosniff",
  };
  if (cors !== "*") baseHeaders.vary = "origin";

  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...baseHeaders, "access-control-allow-methods": "GET, HEAD, OPTIONS" });
    res.end();
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...baseHeaders, "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
    return;
  }

  const parsed = new URL(req.url ?? "/api/android-release", "http://localhost");
  const release = await resolveLatestRelease();

  if (parsed.searchParams.get("download") === "1") {
    if (!isTrustedHttpsUrl(release.apkUrl)) {
      res.writeHead(502, { ...baseHeaders, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Invalid release download URL" }));
      return;
    }
    res.writeHead(302, {
      ...baseHeaders,
      location: release.apkUrl,
      "cache-control": "no-store",
    });
    res.end();
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "public, max-age=180, stale-while-revalidate=300",
  });
  res.end(req.method === "HEAD" ? undefined : JSON.stringify(release));
}
