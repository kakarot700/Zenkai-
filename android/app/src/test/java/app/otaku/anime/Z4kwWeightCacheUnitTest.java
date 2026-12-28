package app.otaku.anime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.atomic.AtomicInteger;

public class Z4kwWeightCacheUnitTest {

    @Rule
    public TemporaryFolder tempFolder = new TemporaryFolder();

    private static byte[] buildZ4kwInt8Pack(int version, int paramCount, float scale, byte fillValue) {
        int layerCount = 1;
        int payloadLen = Z4kwWeightCache.Z4KW_LAYER_DESC_BYTES + paramCount;
        byte[] all = new byte[Z4kwWeightCache.Z4KW_HEADER_BYTES + payloadLen];
        ByteBuffer buf = ByteBuffer.wrap(all).order(ByteOrder.LITTLE_ENDIAN);

        // Layer descriptor
        int descOffset = Z4kwWeightCache.Z4KW_HEADER_BYTES;
        buf.putShort(descOffset, (short) 4);       // inChannels
        buf.putShort(descOffset + 2, (short) 8);   // outChannels
        buf.putShort(descOffset + 4, (short) 3);   // kernelSize
        buf.putShort(descOffset + 6, (short) 1);   // stride
        buf.putFloat(descOffset + 8, scale);       // scale
        buf.putInt(descOffset + 12, paramCount);   // weightCount

        // Quantized int8 weights
        int dataOffset = descOffset + Z4kwWeightCache.Z4KW_LAYER_DESC_BYTES;
        for (int i = 0; i < paramCount; i++) {
            all[dataOffset + i] = fillValue;
        }

        long crc = Z4kwWeightCache.computeCrc32(all, Z4kwWeightCache.Z4KW_HEADER_BYTES, payloadLen);

        // Header
        buf.putInt(0, Z4kwWeightCache.Z4KW_MAGIC);
        buf.putShort(4, (short) version);
        buf.putShort(6, (short) Z4kwWeightCache.Z4KW_QUANT_INT8);
        buf.putInt(8, paramCount);
        buf.putInt(12, layerCount);
        buf.putInt(16, (int) crc);
        buf.putInt(20, 7);

        return all;
    }

    private static byte[] buildZ4kwV2Fp16Pack(int[] halfBits) {
        int paramCount = halfBits.length;
        int layerCount = 1;
        int payloadLen = Z4kwWeightCache.Z4KW_LAYER_DESC_BYTES + paramCount * 2;
        byte[] all = new byte[Z4kwWeightCache.Z4KW_HEADER_BYTES + payloadLen];
        ByteBuffer buf = ByteBuffer.wrap(all).order(ByteOrder.LITTLE_ENDIAN);

        int descOffset = Z4kwWeightCache.Z4KW_HEADER_BYTES;
        buf.putShort(descOffset, (short) 3);
        buf.putShort(descOffset + 2, (short) 4);
        buf.putShort(descOffset + 4, (short) 3);
        buf.putShort(descOffset + 6, (short) 1);
        buf.putFloat(descOffset + 8, 1.0f);
        buf.putInt(descOffset + 12, paramCount);

        int dataOffset = descOffset + Z4kwWeightCache.Z4KW_LAYER_DESC_BYTES;
        for (int i = 0; i < paramCount; i++) {
            buf.putShort(dataOffset + i * 2, (short) halfBits[i]);
        }

        long crc = Z4kwWeightCache.computeCrc32(all, Z4kwWeightCache.Z4KW_HEADER_BYTES, payloadLen);
        buf.putInt(0, Z4kwWeightCache.Z4KW_MAGIC);
        buf.putShort(4, (short) Z4kwWeightCache.Z4KW_VERSION_V2);
        buf.putShort(6, (short) Z4kwWeightCache.Z4KW_QUANT_FP16);
        buf.putInt(8, paramCount);
        buf.putInt(12, layerCount);
        buf.putInt(16, (int) crc);
        buf.putInt(20, 12);

        return all;
    }

    @Test
    public void parsesValidZ4kwV1Int8Pack() {
        byte[] pack = buildZ4kwInt8Pack(
            Z4kwWeightCache.Z4KW_VERSION_V1,
            Z4kwWeightCache.Z4KW_V1_EXPECTED_PARAMS,
            0.025f,
            (byte) -40
        );
        Z4kwWeightCache.ParsedWeights parsed = Z4kwWeightCache.parse(pack);
        assertEquals(Z4kwWeightCache.Z4KW_VERSION_V1, parsed.version);
        assertEquals(Z4kwWeightCache.Z4KW_QUANT_INT8, parsed.quantFormat);
        assertEquals(Z4kwWeightCache.Z4KW_V1_EXPECTED_PARAMS, parsed.paramCount);
        assertEquals(1, parsed.layerCount);
        assertEquals(1, parsed.layers.size());
        assertEquals(4, parsed.layers.get(0).inChannels);
        assertEquals(8, parsed.layers.get(0).outChannels);
        assertEquals(-1.0f, parsed.weights[0], 1e-5f);
        assertEquals(-1.0f, parsed.weights[parsed.paramCount - 1], 1e-5f);
    }

    @Test
    public void parsesValidZ4kwV2Fp16Pack() {
        // IEEE-754 fp16: 0x3C00 = 1.0, 0xC000 = -2.0, 0x3800 = 0.5, 0x0000 = 0.0
        byte[] pack = buildZ4kwV2Fp16Pack(new int[] { 0x3C00, 0xC000, 0x3800, 0x0000 });
        Z4kwWeightCache.ParsedWeights parsed = Z4kwWeightCache.parse(pack);
        assertEquals(Z4kwWeightCache.Z4KW_VERSION_V2, parsed.version);
        assertEquals(Z4kwWeightCache.Z4KW_QUANT_FP16, parsed.quantFormat);
        assertEquals(4, parsed.paramCount);
        assertEquals(1.0f, parsed.weights[0], 1e-5f);
        assertEquals(-2.0f, parsed.weights[1], 1e-5f);
        assertEquals(0.5f, parsed.weights[2], 1e-5f);
        assertEquals(0.0f, parsed.weights[3], 1e-5f);
    }

    @Test
    public void rejectsCrc32Mismatch() {
        byte[] pack = buildZ4kwInt8Pack(
            Z4kwWeightCache.Z4KW_VERSION_V2,
            128,
            0.01f,
            (byte) 12
        );
        // Flip a bit in the weight payload
        pack[pack.length - 1] ^= 0x01;
        try {
            Z4kwWeightCache.parse(pack);
            fail("Expected IllegalArgumentException for CRC32 mismatch");
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("CRC32 mismatch"));
        }
    }

    @Test
    public void rejectsInvalidMagicAndVersion() {
        byte[] pack = buildZ4kwInt8Pack(
            Z4kwWeightCache.Z4KW_VERSION_V2,
            64,
            0.01f,
            (byte) 5
        );
        pack[0] = 'X';
        try {
            Z4kwWeightCache.parse(pack);
            fail("Expected IllegalArgumentException for bad magic");
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("Invalid Z4KW magic"));
        }
    }

    @Test
    public void handlesCacheMissThenCacheHitAndRecoversCorruptCacheFile() throws Exception {
        File cacheRoot = tempFolder.newFolder("app-cache");
        final byte[] validPack = buildZ4kwInt8Pack(
            Z4kwWeightCache.Z4KW_VERSION_V2,
            1284,
            0.01f,
            (byte) 20
        );
        AtomicInteger fetchCount = new AtomicInteger(0);
        Z4kwWeightCache.ByteFetcher fetcher = url -> {
            fetchCount.incrementAndGet();
            return validPack;
        };

        // 1. Cold cache -> miss -> downloads and persists
        Z4kwWeightCache.CacheResult first = Z4kwWeightCache.getOrFetch(
            cacheRoot,
            "repvgg-8ch",
            "https://example.test/weights/hyperres-repvgg-8ch.z4kw.bin",
            fetcher
        );
        assertFalse(first.cacheHit);
        assertEquals(1, fetchCount.get());
        assertNotNull(first.cacheFile);
        assertTrue(first.cacheFile.isFile());
        assertEquals(1284, first.weights.paramCount);

        // 2. Warm cache -> hit -> zero network fetches
        Z4kwWeightCache.CacheResult second = Z4kwWeightCache.getOrFetch(
            cacheRoot,
            "repvgg-8ch",
            "https://example.test/weights/hyperres-repvgg-8ch.z4kw.bin",
            fetcher
        );
        assertTrue(second.cacheHit);
        assertEquals(1, fetchCount.get());
        assertEquals(1284, second.weights.paramCount);

        // 3. Corrupt cached file on disk -> self-heals by re-fetching
        try (FileOutputStream fos = new FileOutputStream(second.cacheFile)) {
            fos.write(new byte[] { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24 });
        }
        Z4kwWeightCache.CacheResult third = Z4kwWeightCache.getOrFetch(
            cacheRoot,
            "repvgg-8ch",
            "https://example.test/weights/hyperres-repvgg-8ch.z4kw.bin",
            fetcher
        );
        assertFalse(third.cacheHit);
        assertEquals(2, fetchCount.get());
        assertEquals(1284, third.weights.paramCount);
    }
}
