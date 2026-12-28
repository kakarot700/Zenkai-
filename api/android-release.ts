// Public Zenkai Android release metadata and direct APK redirect.
//
// The source repository stays private. Signed releases are committed under public/downloads and served
// through this first-party download endpoint.
import type { IncomingMessage, ServerResponse } from "node:http";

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
  source: "manifest";
}

const SITE_ORIGIN = "https://zenkai.devs.surf";
const MANIFEST_URL = `${SITE_ORIGIN}/android-release.json`;
// Serve the APK directly from the trusted Vercel origin without redirecting.
const NATIVE_APK_ORIGIN = "https://zenkai-roan.vercel.app";
const nativeApkUrl = (fileName: string) => `${NATIVE_APK_ORIGIN}/downloads/${encodeURIComponent(fileName)}`;
const CACHE_TTL_MS = 60_000;
const FALLBACK: ReleasePayload = {
  ok: true,
  versionName: "2.0.0",
  versionCode: 10,
  apkFileName: "zenkai-2.0.0.apk",
  apkUrl: nativeApkUrl("zenkai-2.0.0.apk"),
  downloadUrl: "/api/android-release?download=1",
  releasePageUrl: SITE_ORIGIN,
  minAndroid: "7.0+",
  sizeBytes: null,
  publishedAt: null,
  notes: [
    "Zenkai 2.0.0 Android release (app.otaku.anime) — promotes all Zankai v2 upgrades back to main Zenkai.",
    "Includes native HyperRes-2x OES/Media3 ExoPlayer renderer, Z4KW on-demand weight cache, Android PiP hardening, Zero-Failure Perf Phases 0-2, and Cloudflare relay offload.",
    "Signed with the original Zenkai v3 release keystore; updates v1.4.2 and earlier in place.",
  ],
  source: "manifest",
};

let cached: { at: number; value: ReleasePayload } | null = null;

async function resolveRelease(): Promise<ReleasePayload> {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  try {
    const response = await fetch(MANIFEST_URL, {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return FALLBACK;
    const raw = (await response.json()) as Record<string, unknown>;
    const versionName =
      typeof raw.versionName === "string" && /^\d+\.\d+(?:\.\d+)?$/.test(raw.versionName)
        ? raw.versionName
        : FALLBACK.versionName;
    const versionCode =
      typeof raw.versionCode === "number" && Number.isSafeInteger(raw.versionCode) && raw.versionCode > 0
        ? raw.versionCode
        : FALLBACK.versionCode;
    const notes = Array.isArray(raw.notes)
      ? raw.notes.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 6)
      : FALLBACK.notes;
    const apkFileName =
      typeof raw.apkFileName === "string" && /^[A-Za-z0-9_.-]+\.apk$/i.test(raw.apkFileName.trim())
        ? raw.apkFileName.trim()
        : FALLBACK.apkFileName;
    const value: ReleasePayload = {
      ...FALLBACK,
      versionName,
      versionCode,
      apkFileName,
      apkUrl: nativeApkUrl(apkFileName),
      sizeBytes:
        typeof raw.sizeBytes === "number" && Number.isSafeInteger(raw.sizeBytes) && raw.sizeBytes > 0
          ? raw.sizeBytes
          : null,
      publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : null,
      minAndroid: typeof raw.minAndroid === "string" ? raw.minAndroid : FALLBACK.minAndroid,
      notes: notes.length ? notes : FALLBACK.notes,
    };
    cached = { at: Date.now(), value };
    return value;
  } catch {
    return FALLBACK;
  }
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-headers": "Accept",
    "x-content-type-options": "nosniff",
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, headers);
    res.end();
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...headers, "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
    return;
  }

  const parsed = new URL(req.url ?? "/api/android-release", SITE_ORIGIN);
  if (parsed.searchParams.get("download") === "1") {
    const release = await resolveRelease();
    const apkUrl = `${SITE_ORIGIN}/downloads/${encodeURIComponent(release.apkFileName)}`;
    try {
      const check = await fetch(apkUrl, {
        method: "HEAD",
        cache: "no-store",
        signal: AbortSignal.timeout(4_000),
      });
      if (!check.ok) {
        res.writeHead(503, {
          ...headers,
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ ok: false, error: `Zenkai ${release.versionName} has not finished publishing yet. Please try again shortly.` }));
        return;
      }
    } catch {
      res.writeHead(503, {
        ...headers,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ ok: false, error: "The APK download is temporarily unavailable. Please try again shortly." }));
      return;
    }
    res.writeHead(302, { ...headers, location: apkUrl, "cache-control": "no-store" });
    res.end();
    return;
  }

  const release = await resolveRelease();
  res.writeHead(200, {
    ...headers,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "public, max-age=60, stale-while-revalidate=120",
  });
  res.end(req.method === "HEAD" ? undefined : JSON.stringify(release));
}
