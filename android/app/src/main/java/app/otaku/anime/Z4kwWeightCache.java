package app.otaku.anime;

import android.content.Context;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.zip.CRC32;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * On-demand `.z4kw.bin` micro-CNN weight downloader, IEEE CRC32 verifier,
 * Z4KW v1/v2 binary parser, and disk cache stored under `context.getCacheDir()/z4kw/`.
 *
 * Keeps `0 B` of weight binaries inside the release APK.
 */
public final class Z4kwWeightCache {

    public static final int Z4KW_MAGIC = 0x574B345A; // "Z4KW" little-endian
    public static final int Z4KW_VERSION_V1 = 1;
    public static final int Z4KW_VERSION_V2 = 2;
    public static final int Z4KW_QUANT_INT8 = 1;
    public static final int Z4KW_QUANT_FP16 = 2;
    public static final int Z4KW_HEADER_BYTES = 24;
    public static final int Z4KW_LAYER_DESC_BYTES = 16;
    public static final int Z4KW_V1_EXPECTED_PARAMS = 1372;
    public static final int Z4KW_V1_LEGACY_PARAMS = 1284;
    public static final int Z4KW_MAX_V2_PARAMS = 200_000;
    public static final int MAX_DOWNLOAD_BYTES = 512 * 1024; // 512 KiB safety cap
    public static final String CACHE_SUBDIR = "z4kw";

    private static volatile OkHttpClient sharedClient;

    public interface ByteFetcher {
        byte[] fetch(String url) throws IOException;
    }

    public static final class LayerDescriptor {
        public final int inChannels;
        public final int outChannels;
        public final int kernelSize;
        public final int stride;
        public final float scale;
        public final int weightCount;
        public final int offset;

        public LayerDescriptor(
            int inChannels,
            int outChannels,
            int kernelSize,
            int stride,
            float scale,
            int weightCount,
            int offset
        ) {
            this.inChannels = inChannels;
            this.outChannels = outChannels;
            this.kernelSize = kernelSize;
            this.stride = stride;
            this.scale = scale;
            this.weightCount = weightCount;
            this.offset = offset;
        }
    }

    public static final class ParsedWeights {
        public final int version;
        public final int quantFormat;
        public final int paramCount;
        public final int layerCount;
        public final long checksum;
        public final int profileId;
        public final List<LayerDescriptor> layers;
        public final float[] weights;

        public ParsedWeights(
            int version,
            int quantFormat,
            int paramCount,
            int layerCount,
            long checksum,
            int profileId,
            List<LayerDescriptor> layers,
            float[] weights
        ) {
            this.version = version;
            this.quantFormat = quantFormat;
            this.paramCount = paramCount;
            this.layerCount = layerCount;
            this.checksum = checksum;
            this.profileId = profileId;
            this.layers = Collections.unmodifiableList(layers);
            this.weights = weights;
        }
    }

    public static final class CacheResult {
        public final ParsedWeights weights;
        public final boolean cacheHit;
        public final File cacheFile;

        public CacheResult(ParsedWeights weights, boolean cacheHit, File cacheFile) {
            this.weights = weights;
            this.cacheHit = cacheHit;
            this.cacheFile = cacheFile;
        }
    }

    private Z4kwWeightCache() {}

    /** Computes standard IEEE 802.3 CRC32 matching `src/lib/hyperResWeights.ts`. */
    public static long computeCrc32(byte[] data, int offset, int length) {
        CRC32 crc = new CRC32();
        crc.update(data, offset, length);
        return crc.getValue() & 0xFFFFFFFFL;
    }

    /** Decodes IEEE-754 binary16 (unsigned 16-bit) to float32. */
    public static float float16BitsToFloat32(int bits) {
        int sign = (bits & 0x8000) != 0 ? -1 : 1;
        int exp = (bits >>> 10) & 0x1F;
        int frac = bits & 0x03FF;
        if (exp == 0) {
            return (float) (sign * Math.pow(2.0, -14) * (frac / 1024.0));
        }
        if (exp == 31) {
            if (frac == 0) {
                return sign > 0 ? Float.POSITIVE_INFINITY : Float.NEGATIVE_INFINITY;
            }
            return Float.NaN;
        }
        return (float) (sign * Math.pow(2.0, exp - 15) * (1.0 + frac / 1024.0));
    }

    /**
     * Validates magic `"Z4KW"`, version (1 or 2), quant format (int8 or fp16),
     * bounds, and IEEE CRC32 checksum, then unpacks layer descriptors and dequantized floats.
     */
    public static ParsedWeights parse(byte[] bytes) {
        if (bytes == null || bytes.length < Z4KW_HEADER_BYTES) {
            throw new IllegalArgumentException(
                "Z4KW weight pack too small (" + (bytes == null ? 0 : bytes.length) + " bytes)"
            );
        }

        ByteBuffer buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
        int magic = buf.getInt(0);
        if (magic != Z4KW_MAGIC) {
            throw new IllegalArgumentException(
                String.format(Locale.US, "Invalid Z4KW magic: 0x%08x", magic)
            );
        }

        int version = buf.getShort(4) & 0xFFFF;
        if (version != Z4KW_VERSION_V1 && version != Z4KW_VERSION_V2) {
            throw new IllegalArgumentException("Unsupported Z4KW version: " + version);
        }

        int quantFormat = buf.getShort(6) & 0xFFFF;
        if (quantFormat != Z4KW_QUANT_INT8 && quantFormat != Z4KW_QUANT_FP16) {
            throw new IllegalArgumentException("Unsupported Z4KW quant format: " + quantFormat);
        }

        int paramCount = buf.getInt(8);
        int layerCount = buf.getInt(12);
        long expectedChecksum = buf.getInt(16) & 0xFFFFFFFFL;
        int profileId = buf.getInt(20);

        if (version == Z4KW_VERSION_V1) {
            if (paramCount != Z4KW_V1_EXPECTED_PARAMS && paramCount != Z4KW_V1_LEGACY_PARAMS) {
                throw new IllegalArgumentException("Unexpected Z4KW v1 param count: " + paramCount);
            }
            if (layerCount <= 0 || layerCount > 16) {
                throw new IllegalArgumentException("Invalid Z4KW v1 layer count: " + layerCount);
            }
        } else {
            if (paramCount <= 0 || paramCount > Z4KW_MAX_V2_PARAMS) {
                throw new IllegalArgumentException("Unexpected Z4KW v2 param count: " + paramCount);
            }
            if (layerCount <= 0 || layerCount > 32) {
                throw new IllegalArgumentException("Invalid Z4KW v2 layer count: " + layerCount);
            }
        }

        long actualChecksum = computeCrc32(bytes, Z4KW_HEADER_BYTES, bytes.length - Z4KW_HEADER_BYTES);
        if (actualChecksum != expectedChecksum) {
            throw new IllegalArgumentException(
                String.format(
                    Locale.US,
                    "Z4KW CRC32 mismatch: expected 0x%08x, got 0x%08x",
                    expectedChecksum,
                    actualChecksum
                )
            );
        }

        int descBytes = layerCount * Z4KW_LAYER_DESC_BYTES;
        int bytesPerWeight = quantFormat == Z4KW_QUANT_FP16 ? 2 : 1;
        long requiredLength = (long) Z4KW_HEADER_BYTES + descBytes + (long) paramCount * bytesPerWeight;
        if (bytes.length < requiredLength) {
            throw new IllegalArgumentException(
                "Truncated Z4KW payload (" + bytes.length + " < " + requiredLength + ")"
            );
        }

        List<LayerDescriptor> layers = new ArrayList<>(layerCount);
        float[] weights = new float[paramCount];

        int descOffset = Z4KW_HEADER_BYTES;
        int dataOffset = Z4KW_HEADER_BYTES + descBytes;
        int paramOffset = 0;

        for (int i = 0; i < layerCount; i++) {
            int inChannels = buf.getShort(descOffset) & 0xFFFF;
            int outChannels = buf.getShort(descOffset + 2) & 0xFFFF;
            int kernelSize = buf.getShort(descOffset + 4) & 0xFFFF;
            int stride = buf.getShort(descOffset + 6) & 0xFFFF;
            float scale = buf.getFloat(descOffset + 8);
            int weightCount = buf.getInt(descOffset + 12);
            descOffset += Z4KW_LAYER_DESC_BYTES;

            if (weightCount < 0 || (long) paramOffset + (long) weightCount > (long) paramCount) {
                throw new IllegalArgumentException("Z4KW layer " + i + " overflows paramCount");
            }

            layers.add(
                new LayerDescriptor(
                    inChannels,
                    outChannels,
                    kernelSize,
                    stride,
                    scale,
                    weightCount,
                    paramOffset
                )
            );

            for (int j = 0; j < weightCount; j++) {
                if (quantFormat == Z4KW_QUANT_INT8) {
                    byte q = bytes[dataOffset++];
                    weights[paramOffset + j] = q * scale;
                } else {
                    int halfBits = buf.getShort(dataOffset) & 0xFFFF;
                    dataOffset += 2;
                    weights[paramOffset + j] = float16BitsToFloat32(halfBits);
                }
            }
            paramOffset += weightCount;
        }

        if (paramOffset != paramCount) {
            throw new IllegalArgumentException(
                "Z4KW layer weight sum mismatch (" + paramOffset + " != " + paramCount + ")"
            );
        }

        return new ParsedWeights(
            version,
            quantFormat,
            paramCount,
            layerCount,
            actualChecksum,
            profileId,
            layers,
            weights
        );
    }

    /** Sanitizes a profile name into a safe filename under `cacheDir/z4kw/`. */
    public static String sanitizeProfileName(String profile) {
        if (profile == null || profile.trim().isEmpty()) {
            return "repvgg-8ch";
        }
        String cleaned = profile.trim().toLowerCase(Locale.US).replaceAll("[^a-z0-9._-]", "-");
        if (cleaned.isEmpty() || ".".equals(cleaned) || "..".equals(cleaned)) {
            return "repvgg-8ch";
        }
        return cleaned;
    }

    /** Returns the on-demand weight filename for a given preset/profile. */
    public static String resolveWeightFileName(String profile) {
        String key = sanitizeProfileName(profile);
        switch (key) {
            case "crisp":
            case "hq":
                return "hyperres-2x-hq.z4kw.bin";
            case "cam":
                return "hyperres-2x-cam.z4kw.bin";
            case "lite-v2":
                return "hyperres-lite-v2.z4kw.bin";
            case "repvgg-16ch":
                return "hyperres-repvgg-16ch.z4kw.bin";
            case "balanced":
                return "hyperres-2x-balanced.z4kw.bin";
            case "auto":
            case "classic-90s":
            case "repvgg-8ch":
            default:
                return "hyperres-repvgg-8ch.z4kw.bin";
        }
    }

    /**
     * Loads a validated `.z4kw.bin` pack from `cacheRoot/z4kw/`, or downloads it on demand
     * via `fetcher`, verifies CRC32/header, and writes atomically to disk.
     */
    public static CacheResult getOrFetch(
        File cacheRoot,
        String profile,
        String url,
        ByteFetcher fetcher
    ) throws IOException {
        if (cacheRoot == null) {
            throw new IllegalArgumentException("cacheRoot must not be null");
        }
        File dir = new File(cacheRoot, CACHE_SUBDIR);
        if (!dir.exists() && !dir.mkdirs() && !dir.exists()) {
            throw new IOException("Unable to create z4kw cache directory: " + dir.getAbsolutePath());
        }

        String fileName = resolveWeightFileName(profile);
        File target = new File(dir, fileName);

        // 1. Try disk cache hit first (re-verify CRC32 to guard against corrupt cache files)
        if (target.isFile() && target.length() >= Z4KW_HEADER_BYTES && target.length() <= MAX_DOWNLOAD_BYTES) {
            try {
                byte[] cached = readFileBytes(target);
                ParsedWeights parsed = parse(cached);
                return new CacheResult(parsed, true, target);
            } catch (Exception ignored) {
                // Corrupt cached file — remove and re-fetch cleanly
                //noinspection ResultOfMethodCallIgnored
                target.delete();
            }
        }

        if (url == null || url.trim().isEmpty()) {
            throw new IOException("No URL provided for uncached Z4KW profile: " + fileName);
        }
        if (fetcher == null) {
            throw new IllegalArgumentException("fetcher must not be null");
        }

        // 2. Cache miss: fetch on demand, validate before persisting
        byte[] downloaded = fetcher.fetch(url.trim());
        if (downloaded == null || downloaded.length < Z4KW_HEADER_BYTES) {
            throw new IOException("Empty or truncated Z4KW download from " + url);
        }
        if (downloaded.length > MAX_DOWNLOAD_BYTES) {
            throw new IOException("Z4KW download exceeds max size: " + downloaded.length);
        }

        ParsedWeights parsed = parse(downloaded);
        writeFileAtomic(target, downloaded);
        return new CacheResult(parsed, false, target);
    }

    /** Convenience Android entry point using `context.getCacheDir()/z4kw/` and OkHttp. */
    public static CacheResult loadForContext(
        Context context,
        String profile,
        String weightsBaseUrl
    ) throws IOException {
        if (context == null) {
            throw new IllegalArgumentException("context must not be null");
        }
        String fileName = resolveWeightFileName(profile);
        String url = null;
        if (weightsBaseUrl != null && !weightsBaseUrl.trim().isEmpty()) {
            String base = weightsBaseUrl.trim();
            if (base.endsWith(".z4kw.bin")) {
                url = base;
            } else if (base.endsWith("/")) {
                url = base + fileName;
            } else {
                url = base + "/" + fileName;
            }
        }
        return getOrFetch(context.getCacheDir(), profile, url, Z4kwWeightCache::fetchHttpBytes);
    }

    private static OkHttpClient getHttpClient() {
        OkHttpClient client = sharedClient;
        if (client == null) {
            synchronized (Z4kwWeightCache.class) {
                client = sharedClient;
                if (client == null) {
                    client = new OkHttpClient.Builder()
                        .connectTimeout(6, TimeUnit.SECONDS)
                        .readTimeout(8, TimeUnit.SECONDS)
                        .followRedirects(true)
                        .build();
                    sharedClient = client;
                }
            }
        }
        return client;
    }

    private static byte[] fetchHttpBytes(String url) throws IOException {
        Request request = new Request.Builder()
            .url(url)
            .header("Accept", "application/octet-stream")
            .build();
        try (Response response = getHttpClient().newCall(request).execute()) {
            if (!response.isSuccessful()) {
                throw new IOException("HTTP " + response.code() + " fetching " + url);
            }
            ResponseBody body = response.body();
            if (body == null) {
                throw new IOException("Empty response body fetching " + url);
            }
            return readStreamBounded(body.byteStream(), MAX_DOWNLOAD_BYTES);
        }
    }

    private static byte[] readFileBytes(File file) throws IOException {
        try (FileInputStream fis = new FileInputStream(file)) {
            return readStreamBounded(fis, MAX_DOWNLOAD_BYTES);
        }
    }

    private static byte[] readStreamBounded(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(4096);
        byte[] chunk = new byte[4096];
        int total = 0;
        int read;
        while ((read = in.read(chunk)) != -1) {
            total += read;
            if (total > maxBytes) {
                throw new IOException("Z4KW stream exceeded " + maxBytes + " bytes");
            }
            out.write(chunk, 0, read);
        }
        return out.toByteArray();
    }

    private static void writeFileAtomic(File target, byte[] data) throws IOException {
        File parent = target.getParentFile();
        File tmp = File.createTempFile(target.getName() + ".", ".tmp", parent);
        boolean written = false;
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(data);
            fos.getFD().sync();
            written = true;
        } finally {
            if (!written) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        }
        if (!tmp.renameTo(target)) {
            // Fallback for filesystems where rename over existing fails
            if (target.exists() && !target.delete()) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
                throw new IOException("Failed to replace cached file: " + target.getAbsolutePath());
            }
            if (!tmp.renameTo(target)) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
                throw new IOException("Failed to rename temp weight file: " + target.getAbsolutePath());
            }
        }
    }
}
