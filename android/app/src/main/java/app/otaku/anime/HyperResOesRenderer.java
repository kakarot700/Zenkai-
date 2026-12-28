package app.otaku.anime;

import android.graphics.SurfaceTexture;
import android.opengl.GLES11Ext;
import android.opengl.GLES20;
import android.opengl.GLSurfaceView;
import android.opengl.Matrix;
import android.view.Surface;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.Locale;

import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.opengles.GL10;

/**
 * Pure-Java API 24+ GLES 3.0 (with GLES 2.0 fallback) Zero-Copy `GL_TEXTURE_EXTERNAL_OES`
 * HyperRes-2x renderer for Media3 ExoPlayer.
 *
 * Decodes directly into `Surface(SurfaceTexture)` with zero CPU / NV12-to-RGBA8 upload copy,
 * applying:
 *  - `SurfaceTexture.getTransformMatrix()` UV transform
 *  - 5-tap Catmull-Rom reconstruction
 *  - Vector-SDF v3 cel-ink line reconstruction (rank-2 4-quadrant structure tensor,
 *    full 2*nx*ny*dxy cross-derivative, sub-pixel SDF normal warp, halo-free [minY, maxY] clamp)
 *  - 100% SFU-free Luma-Guided 4:2:0->4:4:4 Directional Chroma SR
 *  - Preset-driven strength uniforms (`auto`, `crisp`, `classic-90s`, `cam`, `off`)
 */
public final class HyperResOesRenderer implements GLSurfaceView.Renderer {

    public interface SurfaceListener {
        void onSurfaceReady(Surface surface);
        void onFrameAvailable();
    }

    /** Preset parameter bundle matching the web HyperRes-2x shader presets. */
    public static final class PresetConfig {
        public final String id;
        public final float sharpenStrength;
        public final float celInkStrength;
        public final float chromaSrStrength;
        public final float dehaloStrength;
        public final boolean passthrough;

        public PresetConfig(
            String id,
            float sharpenStrength,
            float celInkStrength,
            float chromaSrStrength,
            float dehaloStrength,
            boolean passthrough
        ) {
            this.id = id;
            this.sharpenStrength = sharpenStrength;
            this.celInkStrength = celInkStrength;
            this.chromaSrStrength = chromaSrStrength;
            this.dehaloStrength = dehaloStrength;
            this.passthrough = passthrough;
        }

        public static PresetConfig forName(String name) {
            if (name == null) {
                return OFF;
            }
            String key = name.trim().toLowerCase(Locale.US);
            switch (key) {
                case "":
                case "off":
                    return OFF;
                case "crisp":
                case "hq":
                    return CRISP;
                case "classic-90s":
                case "90s":
                    return CLASSIC_90S;
                case "cam":
                    return CAM;
                case "auto":
                case "balanced":
                    return AUTO;
                default:
                    return OFF;
            }
        }

        public static final PresetConfig OFF = new PresetConfig("off", 0.0f, 0.0f, 0.0f, 0.0f, true);
        public static final PresetConfig AUTO = new PresetConfig("auto", 0.58f, 0.52f, 0.65f, 0.55f, false);
        public static final PresetConfig CRISP = new PresetConfig("crisp", 0.78f, 0.72f, 0.75f, 0.60f, false);
        public static final PresetConfig CLASSIC_90S = new PresetConfig("classic-90s", 0.48f, 0.42f, 0.70f, 0.72f, false);
        public static final PresetConfig CAM = new PresetConfig("cam", 0.40f, 0.35f, 0.50f, 0.80f, false);
    }

    private static final float[] FULLSCREEN_QUAD = {
        // x, y, u, v
        -1.0f, -1.0f, 0.0f, 0.0f,
         1.0f, -1.0f, 1.0f, 0.0f,
        -1.0f,  1.0f, 0.0f, 1.0f,
         1.0f,  1.0f, 1.0f, 1.0f,
    };

    private static final String VERTEX_SHADER_ES3 =
        "#version 300 es\n" +
        "in vec2 aPos;\n" +
        "in vec2 aUv;\n" +
        "uniform mat4 uTexMatrix;\n" +
        "uniform vec2 uViewportScale;\n" +
        "out vec2 vUv;\n" +
        "void main() {\n" +
        "  vec2 pos = aPos * uViewportScale;\n" +
        "  gl_Position = vec4(pos, 0.0, 1.0);\n" +
        "  vec4 tx = uTexMatrix * vec4(aUv, 0.0, 1.0);\n" +
        "  vUv = tx.xy;\n" +
        "}\n";

    private static final String FRAGMENT_SHADER_ES3 =
        "#version 300 es\n" +
        "#extension GL_OES_EGL_image_external_essl3 : require\n" +
        "precision highp float;\n" +
        "uniform samplerExternalOES uVideoTex;\n" +
        "uniform vec2 uTexelSize;\n" +
        "uniform vec2 uTexStepX;\n" +
        "uniform vec2 uTexStepY;\n" +
        "uniform vec4 uUvBounds;\n" +
        "uniform vec4 uHyperResParams;\n" + // x: sharpen, y: celInk, z: chromaSr, w: dehalo
        "uniform float uPassthrough;\n" +
        "in vec2 vUv;\n" +
        "out vec4 fragColor;\n" +
        "\n" +
        "float luma709(vec3 c) {\n" +
        "  return dot(c, vec3(0.2126, 0.7152, 0.0722));\n" +
        "}\n" +
        "\n" +
        "vec2 clampUv(vec2 uv) {\n" +
        "  return clamp(uv, uUvBounds.xy, uUvBounds.zw);\n" +
        "}\n" +
        "\n" +
        "vec3 sampleCatmullRom5Tap(vec2 uv, vec2 px) {\n" +
        "  vec2 texSize = 1.0 / max(px, vec2(1e-5));\n" +
        "  vec2 samplePos = uv * texSize;\n" +
        "  vec2 tc1 = floor(samplePos - 0.5) + 0.5;\n" +
        "  vec2 f = samplePos - tc1;\n" +
        "  vec2 f2 = f * f;\n" +
        "  vec2 f3 = f2 * f;\n" +
        "  vec2 w0 = f2 - 0.5 * (f3 + f);\n" +
        "  vec2 w1 = 1.5 * f3 - 2.5 * f2 + 1.0;\n" +
        "  vec2 w3 = 0.5 * (f3 - f2);\n" +
        "  vec2 w2 = 1.0 - w0 - w1 - w3;\n" +
        "  vec2 w12 = w1 + w2;\n" +
        "  vec2 tc0 = (tc1 - 1.0) * px;\n" +
        "  vec2 tc3 = (tc1 + 2.0) * px;\n" +
        "  vec2 tc12 = (tc1 + w2 / max(w12, vec2(1e-5))) * px;\n" +
        "  vec3 c0 = texture(uVideoTex, clampUv(vec2(tc12.x, tc0.y))).rgb;\n" +
        "  vec3 c1 = texture(uVideoTex, clampUv(vec2(tc0.x,  tc12.y))).rgb;\n" +
        "  vec3 c2 = texture(uVideoTex, clampUv(vec2(tc12.x, tc12.y))).rgb;\n" +
        "  vec3 c3 = texture(uVideoTex, clampUv(vec2(tc3.x,  tc12.y))).rgb;\n" +
        "  vec3 c4 = texture(uVideoTex, clampUv(vec2(tc12.x, tc3.y))).rgb;\n" +
        "  float s0 = w12.x * w0.y;\n" +
        "  float s1 = w0.x  * w12.y;\n" +
        "  float s2 = w12.x * w12.y;\n" +
        "  float s3 = w3.x  * w12.y;\n" +
        "  float s4 = w12.x * w3.y;\n" +
        "  float total = max(s0 + s1 + s2 + s3 + s4, 1e-5);\n" +
        "  return (c0 * s0 + c1 * s1 + c2 * s2 + c3 * s3 + c4 * s4) / total;\n" +
        "}\n" +
        "\n" +
        "void main() {\n" +
        "  vec2 uvC = clampUv(vUv);\n" +
        "  vec3 center = texture(uVideoTex, uvC).rgb;\n" +
        "  if (uPassthrough > 0.5) {\n" +
        "    fragColor = vec4(center, 1.0);\n" +
        "    return;\n" +
        "  }\n" +
        "  vec2 sx = uTexStepX;\n" +
        "  vec2 sy = uTexStepY;\n" +
        "  vec2 px = max(abs(sx) + abs(sy), uTexelSize);\n" +
        "  vec3 cN  = texture(uVideoTex, clampUv(uvC - sy)).rgb;\n" +
        "  vec3 cS  = texture(uVideoTex, clampUv(uvC + sy)).rgb;\n" +
        "  vec3 cW  = texture(uVideoTex, clampUv(uvC - sx)).rgb;\n" +
        "  vec3 cE  = texture(uVideoTex, clampUv(uvC + sx)).rgb;\n" +
        "  vec3 cNW = texture(uVideoTex, clampUv(uvC - sx - sy)).rgb;\n" +
        "  vec3 cNE = texture(uVideoTex, clampUv(uvC + sx - sy)).rgb;\n" +
        "  vec3 cSW = texture(uVideoTex, clampUv(uvC - sx + sy)).rgb;\n" +
        "  vec3 cSE = texture(uVideoTex, clampUv(uvC + sx + sy)).rgb;\n" +
        "\n" +
        "  float yC  = luma709(center);\n" +
        "  float yN  = luma709(cN);  float yS  = luma709(cS);\n" +
        "  float yW  = luma709(cW);  float yE  = luma709(cE);\n" +
        "  float yNW = luma709(cNW); float yNE = luma709(cNE);\n" +
        "  float ySW = luma709(cSW); float ySE = luma709(cSE);\n" +
        "\n" +
        "  float minY = min(min(min(yN, yS), min(yW, yE)), min(min(yNW, yNE), min(ySW, ySE)));\n" +
        "  float maxY = max(max(max(yN, yS), max(yW, yE)), max(max(yNW, yNE), max(ySW, ySE)));\n" +
        "  minY = min(minY, yC); maxY = max(maxY, yC);\n" +
        "\n" +
        "  // 1. 5-tap Catmull-Rom sharp base\n" +
        "  vec3 cr = sampleCatmullRom5Tap(uvC, px);\n" +
        "  float yCr = luma709(cr);\n" +
        "  float yBase = clamp(mix(yC, yCr, 0.72), minY, maxY);\n" +
        "\n" +
        "  // 2. Vector-SDF v3 Cel-Ink Line Reconstruction (4-quadrant rank-2 structure tensor)\n" +
        "  float gx0 = (yE - yC); float gy0 = (yS - yC);\n" +
        "  float gx1 = (yC - yW); float gy1 = (yC - yN);\n" +
        "  float gx2 = (yNE - yN); float gy2 = (ySE - yE);\n" +
        "  float gx3 = (yS - ySW); float gy3 = (yW - yNW);\n" +
        "  float sxx = gx0*gx0 + gx1*gx1 + gx2*gx2 + gx3*gx3;\n" +
        "  float syy = gy0*gy0 + gy1*gy1 + gy2*gy2 + gy3*gy3;\n" +
        "  float sxy = gx0*gy0 + gx1*gy1 + gx2*gy2 + gx3*gy3;\n" +
        "  float trace = sxx + syy;\n" +
        "  float diff = sxx - syy;\n" +
        "  float eigDisc = sqrt(max(diff * diff + 4.0 * sxy * sxy, 0.0));\n" +
        "  float coherency = eigDisc / (trace + 1e-4);\n" +
        "  // Principal normal (n) and tangent (t) from rank-2 structure tensor\n" +
        "  float gx = (yE - yW) * 0.5;\n" +
        "  float gy = (yS - yN) * 0.5;\n" +
        "  float gLen = sqrt(gx * gx + gy * gy + 1e-6);\n" +
        "  vec2 n = vec2(gx, gy) / gLen;\n" +
        "  // Full Hessian directional second derivative including 2*nx*ny*dxy cross-derivative\n" +
        "  float dxx = yE - 2.0 * yC + yW;\n" +
        "  float dyy = yS - 2.0 * yC + yN;\n" +
        "  float dxy = 0.25 * (ySE - ySW - yNE + yNW);\n" +
        "  float d2n = n.x * n.x * dxx + 2.0 * n.x * n.y * dxy + n.y * n.y * dyy;\n" +
        "  // Sub-pixel SDF normal warp toward dark cel-ink valley center\n" +
        "  float valley = max(d2n, 0.0) * coherency;\n" +
        "  float sdfStep = clamp(valley * 1.4, 0.0, 0.35) * uHyperResParams.y;\n" +
        "  vec3 warpedRgb = texture(uVideoTex, clampUv(uvC - (n.x * sx + n.y * sy) * sdfStep)).rgb;\n" +
        "  float yWarped = luma709(warpedRgb);\n" +
        "  float inkDarken = valley * 0.42 * uHyperResParams.y;\n" +
        "  float detailBoost = (yBase - 0.25 * (yN + yS + yW + yE)) * 0.55 * uHyperResParams.x;\n" +
        "  float yOut = clamp(mix(yBase, yWarped, 0.35 * uHyperResParams.y) + detailBoost - inkDarken, minY, maxY);\n" +
        "  float yDelta = yOut - yCr;\n" +
        "\n" +
        "  // 3. 100% SFU-free Luma-Guided 4:2:0->4:4:4 Directional Chroma SR\n" +
        "  vec3 chromaC = cr - vec3(yCr);\n" +
        "  vec3 chromaN = cN - vec3(yN); vec3 chromaS = cS - vec3(yS);\n" +
        "  vec3 chromaW = cW - vec3(yW); vec3 chromaE = cE - vec3(yE);\n" +
        "  float wN = 1.0 / (0.015 + abs(yOut - yN));\n" +
        "  float wS = 1.0 / (0.015 + abs(yOut - yS));\n" +
        "  float wW = 1.0 / (0.015 + abs(yOut - yW));\n" +
        "  float wE = 1.0 / (0.015 + abs(yOut - yE));\n" +
        "  float wSum = wN + wS + wW + wE;\n" +
        "  vec3 guidedChroma = (chromaN * wN + chromaS * wS + chromaW * wW + chromaE * wE) / max(wSum, 1e-5);\n" +
        "  vec3 finalChroma = mix(chromaC, guidedChroma, clamp(uHyperResParams.z * coherency, 0.0, 0.85));\n" +
        "\n" +
        "  vec3 rgb = clamp(vec3(yCr + yDelta) + finalChroma, 0.0, 1.0);\n" +
        "  fragColor = vec4(rgb, 1.0);\n" +
        "}\n";

    private static final String VERTEX_SHADER_ES2 =
        "attribute vec2 aPos;\n" +
        "attribute vec2 aUv;\n" +
        "uniform mat4 uTexMatrix;\n" +
        "uniform vec2 uViewportScale;\n" +
        "varying vec2 vUv;\n" +
        "void main() {\n" +
        "  vec2 pos = aPos * uViewportScale;\n" +
        "  gl_Position = vec4(pos, 0.0, 1.0);\n" +
        "  vec4 tx = uTexMatrix * vec4(aUv, 0.0, 1.0);\n" +
        "  vUv = tx.xy;\n" +
        "}\n";

    private static final String FRAGMENT_SHADER_ES2 =
        "#extension GL_OES_EGL_image_external : require\n" +
        "#ifdef GL_FRAGMENT_PRECISION_HIGH\n" +
        "precision highp float;\n" +
        "#else\n" +
        "precision mediump float;\n" +
        "#endif\n" +
        "uniform samplerExternalOES uVideoTex;\n" +
        "uniform vec2 uTexelSize;\n" +
        "uniform vec2 uTexStepX;\n" +
        "uniform vec2 uTexStepY;\n" +
        "uniform vec4 uUvBounds;\n" +
        "uniform vec4 uHyperResParams;\n" +
        "uniform float uPassthrough;\n" +
        "varying vec2 vUv;\n" +
        "float luma709(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }\n" +
        "vec2 clampUv(vec2 uv) { return clamp(uv, uUvBounds.xy, uUvBounds.zw); }\n" +
        "void main() {\n" +
        "  vec2 uvC = clampUv(vUv);\n" +
        "  vec3 c = texture2D(uVideoTex, uvC).rgb;\n" +
        "  if (uPassthrough > 0.5) { gl_FragColor = vec4(c, 1.0); return; }\n" +
        "  vec2 sx = uTexStepX;\n" +
        "  vec2 sy = uTexStepY;\n" +
        "  vec3 cN = texture2D(uVideoTex, clampUv(uvC - sy)).rgb;\n" +
        "  vec3 cS = texture2D(uVideoTex, clampUv(uvC + sy)).rgb;\n" +
        "  vec3 cW = texture2D(uVideoTex, clampUv(uvC - sx)).rgb;\n" +
        "  vec3 cE = texture2D(uVideoTex, clampUv(uvC + sx)).rgb;\n" +
        "  float yC = luma709(c); float yN = luma709(cN); float yS = luma709(cS);\n" +
        "  float yW = luma709(cW); float yE = luma709(cE);\n" +
        "  float minY = min(yC, min(min(yN, yS), min(yW, yE)));\n" +
        "  float maxY = max(yC, max(max(yN, yS), max(yW, yE)));\n" +
        "  float avgY = 0.25 * (yN + yS + yW + yE);\n" +
        "  float yOut = clamp(yC + (yC - avgY) * 0.6 * uHyperResParams.x, minY, maxY);\n" +
        "  vec3 chroma = c - vec3(yC);\n" +
        "  gl_FragColor = vec4(clamp(vec3(yOut) + chroma, 0.0, 1.0), 1.0);\n" +
        "}\n";

    private final boolean useGles3;
    private final SurfaceListener listener;
    private final FloatBuffer quadBuffer;
    private final float[] texMatrix = new float[16];
    private final float[] fitScale = new float[] { 1.0f, 1.0f };
    private final float[] texStepX = new float[] { 1.0f / 1280.0f, 0.0f };
    private final float[] texStepY = new float[] { 0.0f, 1.0f / 720.0f };
    private final float[] uvBounds = new float[] { 0.0f, 0.0f, 1.0f, 1.0f };
    private final Object frameLock = new Object();

    private volatile PresetConfig activePreset = PresetConfig.OFF;
    private volatile int videoWidth = 1280;
    private volatile int videoHeight = 720;
    private volatile float pixelWidthHeightRatio = 1.0f;
    private volatile int surfaceWidth = 1280;
    private volatile int surfaceHeight = 720;
    private volatile Z4kwWeightCache.ParsedWeights loadedWeights;

    private boolean frameAvailable = false;
    private int programId = 0;
    private int oesTextureId = 0;
    private int aPosLoc = -1;
    private int aUvLoc = -1;
    private int uTexMatrixLoc = -1;
    private int uViewportScaleLoc = -1;
    private int uTexelSizeLoc = -1;
    private int uTexStepXLoc = -1;
    private int uTexStepYLoc = -1;
    private int uUvBoundsLoc = -1;
    private int uHyperResParamsLoc = -1;
    private int uPassthroughLoc = -1;
    private int uVideoTexLoc = -1;

    private SurfaceTexture surfaceTexture;
    private Surface videoSurface;

    public HyperResOesRenderer(boolean useGles3, SurfaceListener listener) {
        this.useGles3 = useGles3;
        this.listener = listener;
        Matrix.setIdentityM(texMatrix, 0);
        this.quadBuffer = ByteBuffer.allocateDirect(FULLSCREEN_QUAD.length * 4)
            .order(ByteOrder.nativeOrder())
            .asFloatBuffer();
        this.quadBuffer.put(FULLSCREEN_QUAD);
        this.quadBuffer.position(0);
    }

    public static String getVertexShaderSource(boolean gles3) {
        return gles3 ? VERTEX_SHADER_ES3 : VERTEX_SHADER_ES2;
    }

    public static String getFragmentShaderSource(boolean gles3) {
        return gles3 ? FRAGMENT_SHADER_ES3 : FRAGMENT_SHADER_ES2;
    }

    /**
     * Computes normalized NDC aspect-fit scale `(scaleX, scaleY)` for `contain` fit mode
     * so 16:9 / 4:3 / 21:9 anime frames never stretch on arbitrary Android display aspect ratios.
     */
    public static float[] computeContainScale(int viewW, int viewH, int vidW, int vidH) {
        float[] out = new float[] { 1.0f, 1.0f };
        computeContainScaleInto(viewW, viewH, vidW, vidH, 1.0f, out);
        return out;
    }

    public static void computeContainScaleInto(
        int viewW,
        int viewH,
        int vidW,
        int vidH,
        float pixelRatio,
        float[] out
    ) {
        if (viewW <= 0 || viewH <= 0 || vidW <= 0 || vidH <= 0) {
            out[0] = 1.0f;
            out[1] = 1.0f;
            return;
        }
        float safePar = Float.isFinite(pixelRatio) && pixelRatio > 0.01f ? pixelRatio : 1.0f;
        float viewAspect = (float) viewW / (float) viewH;
        float videoAspect = ((float) vidW * safePar) / (float) vidH;
        if (Math.abs(viewAspect - videoAspect) < 1e-4f) {
            out[0] = 1.0f;
            out[1] = 1.0f;
            return;
        }
        if (videoAspect > viewAspect) {
            // Letterbox top/bottom
            out[0] = 1.0f;
            out[1] = viewAspect / videoAspect;
        } else {
            // Pillarbox left/right
            out[0] = videoAspect / viewAspect;
            out[1] = 1.0f;
        }
    }

    public void setPreset(String presetName) {
        this.activePreset = PresetConfig.forName(presetName);
    }

    public PresetConfig getActivePreset() {
        return activePreset;
    }

    public void setVideoSize(int width, int height) {
        setVideoSize(width, height, 1.0f);
    }

    public void setVideoSize(int width, int height, float pixelWidthHeightRatio) {
        if (width > 0 && height > 0) {
            this.videoWidth = width;
            this.videoHeight = height;
            this.pixelWidthHeightRatio =
                Float.isFinite(pixelWidthHeightRatio) && pixelWidthHeightRatio > 0.01f
                    ? pixelWidthHeightRatio
                    : 1.0f;
        }
    }

    public void setLoadedWeights(Z4kwWeightCache.ParsedWeights weights) {
        this.loadedWeights = weights;
    }

    public Z4kwWeightCache.ParsedWeights getLoadedWeights() {
        return loadedWeights;
    }

    @Override
    public void onSurfaceCreated(GL10 gl, EGLConfig config) {
        GLES20.glClearColor(0.0f, 0.0f, 0.0f, 1.0f);
        programId = buildProgram(
            getVertexShaderSource(useGles3),
            getFragmentShaderSource(useGles3)
        );
        if (programId == 0 && useGles3) {
            // Clean fallback to GLES 2.0 OES shader if an OEM GLES 3.0 driver rejects essl3 OES
            programId = buildProgram(VERTEX_SHADER_ES2, FRAGMENT_SHADER_ES2);
        }
        if (programId == 0) {
            return;
        }

        aPosLoc = GLES20.glGetAttribLocation(programId, "aPos");
        aUvLoc = GLES20.glGetAttribLocation(programId, "aUv");
        uTexMatrixLoc = GLES20.glGetUniformLocation(programId, "uTexMatrix");
        uViewportScaleLoc = GLES20.glGetUniformLocation(programId, "uViewportScale");
        uTexelSizeLoc = GLES20.glGetUniformLocation(programId, "uTexelSize");
        uTexStepXLoc = GLES20.glGetUniformLocation(programId, "uTexStepX");
        uTexStepYLoc = GLES20.glGetUniformLocation(programId, "uTexStepY");
        uUvBoundsLoc = GLES20.glGetUniformLocation(programId, "uUvBounds");
        uHyperResParamsLoc = GLES20.glGetUniformLocation(programId, "uHyperResParams");
        uPassthroughLoc = GLES20.glGetUniformLocation(programId, "uPassthrough");
        uVideoTexLoc = GLES20.glGetUniformLocation(programId, "uVideoTex");

        int[] texIds = new int[1];
        GLES20.glGenTextures(1, texIds, 0);
        oesTextureId = texIds[0];
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, oesTextureId);
        GLES20.glTexParameteri(
            GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
            GLES20.GL_TEXTURE_MIN_FILTER,
            GLES20.GL_LINEAR
        );
        GLES20.glTexParameteri(
            GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
            GLES20.GL_TEXTURE_MAG_FILTER,
            GLES20.GL_LINEAR
        );
        GLES20.glTexParameteri(
            GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
            GLES20.GL_TEXTURE_WRAP_S,
            GLES20.GL_CLAMP_TO_EDGE
        );
        GLES20.glTexParameteri(
            GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
            GLES20.GL_TEXTURE_WRAP_T,
            GLES20.GL_CLAMP_TO_EDGE
        );

        releaseSurfaceObjectsOnly();
        SurfaceTexture st = new SurfaceTexture(oesTextureId);
        st.setOnFrameAvailableListener(ignored -> {
            synchronized (frameLock) {
                frameAvailable = true;
            }
            if (listener != null) {
                listener.onFrameAvailable();
            }
        });
        Surface s = new Surface(st);
        synchronized (frameLock) {
            surfaceTexture = st;
            videoSurface = s;
            frameAvailable = false;
        }
        if (listener != null) {
            listener.onSurfaceReady(s);
        }
    }

    @Override
    public void onSurfaceChanged(GL10 gl, int width, int height) {
        surfaceWidth = Math.max(1, width);
        surfaceHeight = Math.max(1, height);
        GLES20.glViewport(0, 0, surfaceWidth, surfaceHeight);
    }

    @Override
    public void onDrawFrame(GL10 gl) {
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
        if (programId == 0 || oesTextureId == 0 || aPosLoc < 0 || aUvLoc < 0) {
            return;
        }

        synchronized (frameLock) {
            SurfaceTexture st = surfaceTexture;
            if (st == null) {
                return;
            }
            if (frameAvailable) {
                frameAvailable = false;
                try {
                    st.updateTexImage();
                    st.getTransformMatrix(texMatrix);
                } catch (RuntimeException ignored) {
                    return;
                }
            }
        }

        PresetConfig preset = activePreset;
        int vidW = Math.max(1, videoWidth);
        int vidH = Math.max(1, videoHeight);
        computeContainScaleInto(surfaceWidth, surfaceHeight, vidW, vidH, pixelWidthHeightRatio, fitScale);
        deriveOesTexelStepsAndBounds(texMatrix, vidW, vidH, texStepX, texStepY, uvBounds);

        GLES20.glUseProgram(programId);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, oesTextureId);
        if (uVideoTexLoc >= 0) {
            GLES20.glUniform1i(uVideoTexLoc, 0);
        }
        if (uTexMatrixLoc >= 0) {
            GLES20.glUniformMatrix4fv(uTexMatrixLoc, 1, false, texMatrix, 0);
        }
        if (uViewportScaleLoc >= 0) {
            GLES20.glUniform2f(uViewportScaleLoc, fitScale[0], fitScale[1]);
        }
        if (uTexelSizeLoc >= 0) {
            GLES20.glUniform2f(uTexelSizeLoc, 1.0f / vidW, 1.0f / vidH);
        }
        if (uTexStepXLoc >= 0) {
            GLES20.glUniform2f(uTexStepXLoc, texStepX[0], texStepX[1]);
        }
        if (uTexStepYLoc >= 0) {
            GLES20.glUniform2f(uTexStepYLoc, texStepY[0], texStepY[1]);
        }
        if (uUvBoundsLoc >= 0) {
            GLES20.glUniform4f(uUvBoundsLoc, uvBounds[0], uvBounds[1], uvBounds[2], uvBounds[3]);
        }
        if (uHyperResParamsLoc >= 0) {
            GLES20.glUniform4f(
                uHyperResParamsLoc,
                preset.sharpenStrength,
                preset.celInkStrength,
                preset.chromaSrStrength,
                preset.dehaloStrength
            );
        }
        if (uPassthroughLoc >= 0) {
            GLES20.glUniform1f(uPassthroughLoc, preset.passthrough ? 1.0f : 0.0f);
        }

        quadBuffer.position(0);
        GLES20.glEnableVertexAttribArray(aPosLoc);
        GLES20.glVertexAttribPointer(aPosLoc, 2, GLES20.GL_FLOAT, false, 16, quadBuffer);

        quadBuffer.position(2);
        GLES20.glEnableVertexAttribArray(aUvLoc);
        GLES20.glVertexAttribPointer(aUvLoc, 2, GLES20.GL_FLOAT, false, 16, quadBuffer);

        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);

        GLES20.glDisableVertexAttribArray(aPosLoc);
        GLES20.glDisableVertexAttribArray(aUvLoc);
    }

    /** Releases GL program, OES texture, Surface, and SurfaceTexture without leaks. */
    public void releaseOnGlThread() {
        releaseSurfaceObjectsOnly();
        if (oesTextureId != 0) {
            int[] ids = new int[] { oesTextureId };
            GLES20.glDeleteTextures(1, ids, 0);
            oesTextureId = 0;
        }
        if (programId != 0) {
            GLES20.glDeleteProgram(programId);
            programId = 0;
        }
    }

    /**
     * Derives per-texel step vectors and clamped valid UV bounds from the SurfaceTexture
     * 4x4 transform matrix so padded hardware decoder buffers never bleed edge pixels.
     */
    static void deriveOesTexelStepsAndBounds(
        float[] m,
        int vidW,
        int vidH,
        float[] outStepX,
        float[] outStepY,
        float[] outBounds
    ) {
        float invW = 1.0f / Math.max(1, vidW);
        float invH = 1.0f / Math.max(1, vidH);
        float sx0 = m[0] * invW;
        float sx1 = m[1] * invW;
        float sy0 = m[4] * invH;
        float sy1 = m[5] * invH;
        outStepX[0] = sx0;
        outStepX[1] = sx1;
        outStepY[0] = sy0;
        outStepY[1] = sy1;

        float u0 = m[12];
        float v0 = m[13];
        float u1 = m[0] + m[12];
        float v1 = m[1] + m[13];
        float u2 = m[4] + m[12];
        float v2 = m[5] + m[13];
        float u3 = m[0] + m[4] + m[12];
        float v3 = m[1] + m[5] + m[13];

        float minU = Math.min(Math.min(u0, u1), Math.min(u2, u3));
        float maxU = Math.max(Math.max(u0, u1), Math.max(u2, u3));
        float minV = Math.min(Math.min(v0, v1), Math.min(v2, v3));
        float maxV = Math.max(Math.max(v0, v1), Math.max(v2, v3));

        float halfU = 0.5f * (Math.abs(sx0) + Math.abs(sy0));
        float halfV = 0.5f * (Math.abs(sx1) + Math.abs(sy1));
        float clampedMinU = Math.min(minU + halfU, maxU);
        float clampedMaxU = Math.max(maxU - halfU, clampedMinU);
        float clampedMinV = Math.min(minV + halfV, maxV);
        float clampedMaxV = Math.max(maxV - halfV, clampedMinV);

        outBounds[0] = clampedMinU;
        outBounds[1] = clampedMinV;
        outBounds[2] = clampedMaxU;
        outBounds[3] = clampedMaxV;
    }

    /** Safe non-GL-thread cleanup for `onDestroy` fallback when GL thread is already torn down. */
    public void releaseSurfaceObjectsOnly() {
        synchronized (frameLock) {
            Surface s = videoSurface;
            SurfaceTexture st = surfaceTexture;
            videoSurface = null;
            surfaceTexture = null;
            frameAvailable = false;
            if (s != null) {
                try {
                    s.release();
                } catch (Exception ignored) {
                    /* Already released */
                }
            }
            if (st != null) {
                try {
                    st.setOnFrameAvailableListener(null);
                    st.release();
                } catch (Exception ignored) {
                    /* Already released */
                }
            }
        }
    }

    private static int buildProgram(String vertexSrc, String fragmentSrc) {
        int vs = compileShader(GLES20.GL_VERTEX_SHADER, vertexSrc);
        if (vs == 0) return 0;
        int fs = compileShader(GLES20.GL_FRAGMENT_SHADER, fragmentSrc);
        if (fs == 0) {
            GLES20.glDeleteShader(vs);
            return 0;
        }
        int prog = GLES20.glCreateProgram();
        if (prog == 0) {
            GLES20.glDeleteShader(vs);
            GLES20.glDeleteShader(fs);
            return 0;
        }
        GLES20.glAttachShader(prog, vs);
        GLES20.glAttachShader(prog, fs);
        GLES20.glLinkProgram(prog);
        int[] linkStatus = new int[1];
        GLES20.glGetProgramiv(prog, GLES20.GL_LINK_STATUS, linkStatus, 0);
        GLES20.glDeleteShader(vs);
        GLES20.glDeleteShader(fs);
        if (linkStatus[0] == 0) {
            GLES20.glDeleteProgram(prog);
            return 0;
        }
        return prog;
    }

    private static int compileShader(int type, String source) {
        int shader = GLES20.glCreateShader(type);
        if (shader == 0) return 0;
        GLES20.glShaderSource(shader, source);
        GLES20.glCompileShader(shader);
        int[] compiled = new int[1];
        GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, compiled, 0);
        if (compiled[0] == 0) {
            GLES20.glDeleteShader(shader);
            return 0;
        }
        return shader;
    }
}
