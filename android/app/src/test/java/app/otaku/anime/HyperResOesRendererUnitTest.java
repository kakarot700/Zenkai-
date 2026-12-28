package app.otaku.anime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class HyperResOesRendererUnitTest {

    @Test
    public void resolvesAllPresetConfigsCleanly() {
        HyperResOesRenderer.PresetConfig off = HyperResOesRenderer.PresetConfig.forName("off");
        assertTrue(off.passthrough);
        assertEquals(0.0f, off.sharpenStrength, 1e-6f);

        HyperResOesRenderer.PresetConfig auto = HyperResOesRenderer.PresetConfig.forName("auto");
        assertFalse(auto.passthrough);
        assertTrue(auto.sharpenStrength > 0.4f);
        assertTrue(auto.celInkStrength > 0.4f);
        assertTrue(auto.chromaSrStrength > 0.5f);

        HyperResOesRenderer.PresetConfig crisp = HyperResOesRenderer.PresetConfig.forName("crisp");
        assertTrue(crisp.sharpenStrength > auto.sharpenStrength);
        assertTrue(crisp.celInkStrength > auto.celInkStrength);

        HyperResOesRenderer.PresetConfig classic90s = HyperResOesRenderer.PresetConfig.forName("classic-90s");
        assertEquals("classic-90s", classic90s.id);
        assertTrue(classic90s.dehaloStrength > auto.dehaloStrength);

        HyperResOesRenderer.PresetConfig cam = HyperResOesRenderer.PresetConfig.forName("cam");
        assertEquals("cam", cam.id);
        assertTrue(cam.dehaloStrength >= classic90s.dehaloStrength);

        HyperResOesRenderer.PresetConfig fallback = HyperResOesRenderer.PresetConfig.forName("unknown-xyz");
        assertEquals("off", fallback.id);
        assertTrue(fallback.passthrough);

        HyperResOesRenderer.PresetConfig nullFallback = HyperResOesRenderer.PresetConfig.forName(null);
        assertEquals("off", nullFallback.id);
        assertTrue(nullFallback.passthrough);

        HyperResOesRenderer.PresetConfig emptyFallback = HyperResOesRenderer.PresetConfig.forName("   ");
        assertEquals("off", emptyFallback.id);
        assertTrue(emptyFallback.passthrough);
    }

    @Test
    public void gles3AndGles2ShadersContainRequiredOesAndHyperResFeatures() {
        String vs3 = HyperResOesRenderer.getVertexShaderSource(true);
        String fs3 = HyperResOesRenderer.getFragmentShaderSource(true);
        assertTrue(vs3.contains("#version 300 es"));
        assertTrue(vs3.contains("uTexMatrix"));
        assertTrue(fs3.contains("#extension GL_OES_EGL_image_external_essl3 : require"));
        assertTrue(fs3.contains("samplerExternalOES"));
        assertTrue(fs3.contains("sampleCatmullRom5Tap"));
        assertTrue(fs3.contains("2.0 * n.x * n.y * dxy"));
        assertTrue(fs3.contains("guidedChroma"));
        assertFalse(fs3.contains("exp("));

        String vs2 = HyperResOesRenderer.getVertexShaderSource(false);
        String fs2 = HyperResOesRenderer.getFragmentShaderSource(false);
        assertTrue(vs2.contains("uTexMatrix"));
        assertTrue(fs2.contains("#extension GL_OES_EGL_image_external : require"));
        assertTrue(fs2.contains("samplerExternalOES"));
    }

    @Test
    public void computesContainAspectFitScaleAccurately() {
        // 16:9 video in 16:9 viewport -> (1, 1)
        float[] exact = HyperResOesRenderer.computeContainScale(1920, 1080, 1280, 720);
        assertEquals(1.0f, exact[0], 1e-4f);
        assertEquals(1.0f, exact[1], 1e-4f);

        // 16:9 video in 21:9 ultrawide viewport -> pillarbox X < 1, Y = 1
        float[] pillar = HyperResOesRenderer.computeContainScale(2520, 1080, 1280, 720);
        assertTrue(pillar[0] < 0.8f);
        assertEquals(1.0f, pillar[1], 1e-4f);

        // 16:9 video in 4:3 viewport -> letterbox X = 1, Y = 0.75
        float[] letter = HyperResOesRenderer.computeContainScale(1200, 900, 1280, 720);
        assertEquals(1.0f, letter[0], 1e-4f);
        assertEquals(0.75f, letter[1], 1e-4f);

        // Invalid dimensions fall back safely to (1, 1)
        float[] zero = HyperResOesRenderer.computeContainScale(0, 0, 1280, 720);
        assertEquals(1.0f, zero[0], 1e-4f);
        assertEquals(1.0f, zero[1], 1e-4f);
    }
}
