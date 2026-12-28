// Cloudflare Pages mirror of the public Zenkai Android release endpoint.
// The APK itself is served from the site's public/downloads directory.
const SITE_ORIGIN = "https://zenkai.devs.surf";
const NATIVE_APK_ORIGIN = "https://zenkai-roan.vercel.app";
const MANIFEST_URL = `${SITE_ORIGIN}/android-release.json`;
const nativeApkUrl = (fileName: string) => `${NATIVE_APK_ORIGIN}/downloads/${encodeURIComponent(fileName)}`;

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

function responseHeaders(): Headers {
  return new Headers({
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-headers": "Accept",
    "x-content-type-options": "nosniff",
  });
}

async function resolveRelease(): Promise<ReleasePayload> {
  try {
    const response = await fetch(MANIFEST_URL, {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return FALLBACK;
    const raw = (await response.json()) as Record<string, unknown>;
    const notes = Array.isArray(raw.notes)
      ? raw.notes.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 6)
      : FALLBACK.notes;
    const apkFileName =
      typeof raw.apkFileName === "string" && /^[A-Za-z0-9_.-]+\.apk$/i.test(raw.apkFileName.trim())
        ? raw.apkFileName.trim()
        : FALLBACK.apkFileName;
    return {
      ...FALLBACK,
      versionName:
        typeof raw.versionName === "string" && /^\d+\.\d+(?:\.\d+)?$/.test(raw.versionName)
          ? raw.versionName
          : FALLBACK.versionName,
      apkFileName,
      apkUrl: nativeApkUrl(apkFileName),
      versionCode:
        typeof raw.versionCode === "number" && Number.isSafeInteger(raw.versionCode) && raw.versionCode > 0
          ? raw.versionCode
          : FALLBACK.versionCode,
      sizeBytes:
        typeof raw.sizeBytes === "number" && Number.isSafeInteger(raw.sizeBytes) && raw.sizeBytes > 0
          ? raw.sizeBytes
          : null,
      publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : null,
      minAndroid: typeof raw.minAndroid === "string" ? raw.minAndroid : FALLBACK.minAndroid,
      notes: notes.length ? notes : FALLBACK.notes,
    };
  } catch {
    return FALLBACK;
  }
}

export async function onRequest(context: { request: Request }): Promise<Response> {
  const { request } = context;
  const headers = responseHeaders();
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), { status: 405, headers });
  }
  const url = new URL(request.url);
  if (url.searchParams.get("download") === "1") {
    const release = await resolveRelease();
    const apkUrl = `${SITE_ORIGIN}/downloads/${encodeURIComponent(release.apkFileName)}`;
    try {
      const check = await fetch(apkUrl, {
        method: "HEAD",
        cache: "no-store",
        signal: AbortSignal.timeout(4_000),
      });
      if (!check.ok) {
        headers.set("content-type", "application/json; charset=utf-8");
        headers.set("cache-control", "no-store");
        return new Response(
          JSON.stringify({ ok: false, error: `Zenkai ${release.versionName} has not finished publishing yet. Please try again shortly.` }),
          { status: 503, headers }
        );
      }
    } catch {
      headers.set("content-type", "application/json; charset=utf-8");
      headers.set("cache-control", "no-store");
      return new Response(
        JSON.stringify({ ok: false, error: "The APK download is temporarily unavailable. Please try again shortly." }),
        { status: 503, headers }
      );
    }
    headers.set("location", apkUrl);
    headers.set("cache-control", "no-store");
    return new Response(null, { status: 302, headers });
  }
  const release = await resolveRelease();
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "public, max-age=60, stale-while-revalidate=120");
  return new Response(request.method === "HEAD" ? null : JSON.stringify(release), { status: 200, headers });
}
