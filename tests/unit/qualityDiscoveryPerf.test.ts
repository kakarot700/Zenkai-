import test from "node:test";
import assert from "node:assert/strict";
import {
  clearMasterManifestCache,
  extractMasterVariants,
  getCachedMasterManifest,
  MASTER_MANIFEST_CACHE_TTL_MS,
  setCachedMasterManifest,
  setCachedPlaylistDuration,
  variantsToDownloadQualities,
  variantsToPlayerLevels,
} from "../../src/lib/hlsManifestCache.js";
import { clearPlaylistCache, probeMedia } from "../../src/lib/episodeDownload.js";
import { probePlayablePlaylist } from "../../api/source.js";

const SAMPLE_MASTER = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
  "360p/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720',
  "720p/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080',
  "1080p/index.m3u8",
].join("\n");

test("hlsManifestCache: extracts, normalizes, and converts master variants for player and download UIs", () => {
  clearMasterManifestCache();
  const baseUrl = "https://cdn.example.com/hls/master.m3u8";
  const variants = extractMasterVariants(SAMPLE_MASTER, baseUrl);
  assert.equal(variants.length, 3);

  const playerLevels = variantsToPlayerLevels(variants);
  assert.deepEqual(
    playerLevels.map((l) => l.label),
    ["1080p", "720p", "360p"]
  );
  assert.deepEqual(
    playerLevels.map((l) => l.height),
    [1080, 720, 360]
  );

  const downloadQualities = variantsToDownloadQualities(variants);
  assert.deepEqual(
    downloadQualities.map((q) => q.label),
    ["1080p", "720p", "360p"]
  );
  assert.equal(downloadQualities[0].url, "https://cdn.example.com/hls/1080p/index.m3u8");

  const t0 = 1_700_000_000_000;
  setCachedMasterManifest(baseUrl, variants, { now: t0 });
  const hit = getCachedMasterManifest(baseUrl, t0 + 1000);
  assert.ok(hit);
  assert.equal(hit.variants.length, 3);
  assert.equal(hit.duration, null);

  setCachedPlaylistDuration(baseUrl, 1442.5, t0 + 2000);
  const hitWithDuration = getCachedMasterManifest(baseUrl, t0 + 3000);
  assert.ok(hitWithDuration);
  assert.equal(hitWithDuration.duration, 1442.5);

  const expired = getCachedMasterManifest(baseUrl, t0 + MASTER_MANIFEST_CACHE_TTL_MS + 5000);
  assert.equal(expired, null);
  clearMasterManifestCache();
});

test("hlsManifestCache: falls back to bitrate labels when RESOLUTION is omitted", () => {
  const bitrateOnlyMaster = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=1200000",
    "low.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=3600000",
    "high.m3u8",
  ].join("\n");
  const variants = extractMasterVariants(bitrateOnlyMaster, "https://cdn.example.com/master.m3u8");
  const playerLevels = variantsToPlayerLevels(variants);
  assert.equal(playerLevels.length, 2);
  assert.equal(playerLevels[0].label, "3600 kbps");
  assert.equal(playerLevels[1].label, "1200 kbps");
});

test("probeMedia: returns in 0 network fetches when master variants and duration are already cached", async () => {
  clearPlaylistCache();
  const masterUrl = "https://cdn.example.com/instant/master.m3u8";
  const variants = extractMasterVariants(SAMPLE_MASTER, masterUrl);
  const t0 = Date.now();
  setCachedMasterManifest(masterUrl, variants, { duration: 1420, now: t0 });

  let fetchCount = 0;
  const fetchImpl = (async () => {
    fetchCount += 1;
    throw new Error("should not hit network when master + duration are cached");
  }) as unknown as typeof fetch;

  let earlyQualitiesCount = 0;
  const result = await probeMedia(masterUrl, {
    fetchImpl,
    maxHeight: 1080,
    now: t0 + 500,
    onQualities: (qs) => {
      earlyQualitiesCount = qs.length;
    },
  });

  assert.equal(fetchCount, 0);
  assert.equal(earlyQualitiesCount, 3);
  assert.equal(result.duration, 1420);
  assert.equal(result.qualities.length, 3);
  assert.equal(result.autoHeight, 1080);
  clearPlaylistCache();
});

test("probeMedia: emits onQualities immediately after master parse before variant media playlist finishes, and deduplicates concurrent probes", async () => {
  clearPlaylistCache();
  const originalFetch = globalThis.fetch;
  const masterUrl = "https://cdn.example.com/early/master.m3u8";
  const variant1080 = "https://cdn.example.com/early/1080p/index.m3u8";
  let masterFetches = 0;
  let variantFetches = 0;
  let releaseVariant!: () => void;
  const variantGate = new Promise<void>((resolve) => {
    releaseVariant = resolve;
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === masterUrl) {
      masterFetches += 1;
      return new Response(SAMPLE_MASTER);
    }
    if (url === variant1080) {
      variantFetches += 1;
      await variantGate;
      return new Response("#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n#EXTINF:6.0,\nseg1.ts\n#EXT-X-ENDLIST\n");
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  let earlyFiredBeforeVariantResolved = false;
  let variantResolved = false;

  try {
    const p1 = probeMedia(masterUrl, {
      maxHeight: 1080,
      onQualities: (qs) => {
        if (qs.length === 3 && !variantResolved) {
          earlyFiredBeforeVariantResolved = true;
        }
      },
    });
    const p2 = probeMedia(masterUrl, { maxHeight: 1080 });

    // Wait a few ticks so master resolves and onQualities fires while variant is still blocked
    for (let i = 0; i < 10 && !earlyFiredBeforeVariantResolved; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(
      earlyFiredBeforeVariantResolved,
      true,
      "onQualities must fire before the secondary variant media playlist completes"
    );

    variantResolved = true;
    releaseVariant();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(masterFetches, 1, "concurrent probes must share a single master fetch");
    assert.equal(variantFetches, 1, "concurrent probes must share a single variant fetch");
    assert.equal(r1.duration, 12);
    assert.equal(r2.duration, 12);
    assert.equal(r1.qualities.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
    clearPlaylistCache();
  }
});

test("api/source probePlayablePlaylist extracts HLS master variants in 0 extra RTTs", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(SAMPLE_MASTER, { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const probed = await probePlayablePlaylist(
      "https://1.1.1.1/hls/master.m3u8",
      "megaplay.buzz"
    );
    assert.equal(calls, 1);
    assert.equal(probed.playable, true);
    assert.ok(probed.variants);
    assert.equal(probed.variants.length, 3);
    assert.deepEqual(
      probed.variants.map((v) => v.height),
      [1080, 720, 360]
    );
    assert.equal(probed.variants[0].url, "https://1.1.1.1/hls/1080p/index.m3u8");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
