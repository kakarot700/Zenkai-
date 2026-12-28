package app.otaku.anime;

import android.annotation.SuppressLint;
import android.app.ActivityManager;
import android.content.Intent;
import android.content.pm.ConfigurationInfo;
import android.graphics.Color;
import android.net.Uri;
import android.opengl.GLSurfaceView;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.Surface;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.hls.HlsMediaSource;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.MediaSource;

import org.json.JSONObject;

import java.net.URLDecoder;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Opt-in fullscreen native Android zero-copy player for Zenkai (API 24+, pure Java, 0 `.so`).
 *
 * Uses Media3 ExoPlayer (`HlsMediaSource` / `DefaultHttpDataSource`) decoding directly into
 * a GLES 3.0 `GL_TEXTURE_EXTERNAL_OES` `SurfaceTexture` rendered by {@link HyperResOesRenderer}.
 * Returns `{ positionSec, durationSec, completed }` to the caller on exit.
 */
@SuppressLint("UnsafeOptInUsageError")
public class ZenkaiNativePlayerActivity extends AppCompatActivity {

    public static final String EXTRA_URL = "url";
    public static final String EXTRA_HEADERS_JSON = "headersJson";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_START_POSITION_SEC = "startPositionSec";
    public static final String EXTRA_PRESET = "preset";
    public static final String EXTRA_WEIGHTS_BASE_URL = "weightsBaseUrl";

    public static final String RESULT_POSITION_SEC = "positionSec";
    public static final String RESULT_DURATION_SEC = "durationSec";
    public static final String RESULT_COMPLETED = "completed";

    private static final String[] PRESET_CYCLE = { "auto", "crisp", "classic-90s", "cam", "off" };
    private static final long HUD_AUTO_HIDE_MS = 3_500L;
    private static final long PROGRESS_POLL_MS = 500L;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService weightExecutor = Executors.newSingleThreadExecutor();

    private GLSurfaceView glSurfaceView;
    private HyperResOesRenderer renderer;
    private ExoPlayer player;
    private Surface pendingVideoSurface;

    private LinearLayout hudContainer;
    private Button playPauseBtn;
    private Button presetBtn;
    private SeekBar seekBar;
    private TextView timeView;

    private String streamUrl;
    private String headersJson;
    private String titleText;
    private double startPositionSec = 0.0;
    private String activePreset = "off";
    private String weightsBaseUrl;

    private double lastKnownPositionSec = 0.0;
    private double lastKnownDurationSec = 0.0;
    private boolean playbackCompleted = false;
    private boolean userSeeking = false;
    private boolean hudVisible = true;
    private boolean released = false;
    private boolean wasPlayingBeforePause = true;
    private boolean playbackErrorShown = false;

    private final Runnable hideHudRunnable = () -> setHudVisible(false);
    private final Runnable progressPollRunnable = new Runnable() {
        @Override
        public void run() {
            if (isFinishing() || isDestroyed()) return;
            updateProgressUi();
            mainHandler.postDelayed(this, PROGRESS_POLL_MS);
        }
    };

    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        hideSystemBars();

        Intent intent = getIntent();
        streamUrl = intent != null ? intent.getStringExtra(EXTRA_URL) : null;
        headersJson = intent != null ? intent.getStringExtra(EXTRA_HEADERS_JSON) : null;
        titleText = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
        startPositionSec = intent != null
            ? Math.max(0.0, intent.getDoubleExtra(EXTRA_START_POSITION_SEC, 0.0))
            : 0.0;
        String requestedPreset = intent != null ? intent.getStringExtra(EXTRA_PRESET) : null;
        activePreset = HyperResOesRenderer.PresetConfig.forName(requestedPreset).id;
        weightsBaseUrl = intent != null ? intent.getStringExtra(EXTRA_WEIGHTS_BASE_URL) : null;
        lastKnownPositionSec = startPositionSec;

        if (streamUrl == null || streamUrl.trim().isEmpty()) {
            finishWithPlaybackResult();
            return;
        }

        buildPlayerViewHierarchy();
        getOnBackPressedDispatcher().addCallback(
            this,
            new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    finishWithPlaybackResult();
                }
            }
        );
        initExoPlayer();
        fetchWeightsAsync();
    }

    private void buildPlayerViewHierarchy() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        boolean supportsGles3 = supportsOpenGlEs3();
        glSurfaceView = new GLSurfaceView(this);
        glSurfaceView.setEGLContextClientVersion(supportsGles3 ? 3 : 2);
        glSurfaceView.setPreserveEGLContextOnPause(false);

        renderer = new HyperResOesRenderer(
            supportsGles3,
            new HyperResOesRenderer.SurfaceListener() {
                @Override
                public void onSurfaceReady(Surface surface) {
                    mainHandler.post(() -> attachSurfaceToPlayer(surface));
                }

                @Override
                public void onFrameAvailable() {
                    GLSurfaceView view = glSurfaceView;
                    if (view != null) {
                        view.requestRender();
                    }
                }
            }
        );
        renderer.setPreset(activePreset);
        glSurfaceView.setRenderer(renderer);
        glSurfaceView.setRenderMode(GLSurfaceView.RENDERMODE_WHEN_DIRTY);
        glSurfaceView.setOnClickListener(v -> toggleHud());

        root.addView(
            glSurfaceView,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        );

        hudContainer = buildOverlayHud();
        root.addView(
            hudContainer,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        );

        setContentView(root);
        scheduleHudAutoHide();
    }

    private LinearLayout buildOverlayHud() {
        LinearLayout overlay = new LinearLayout(this);
        overlay.setOrientation(LinearLayout.VERTICAL);
        overlay.setGravity(Gravity.CENTER_VERTICAL);
        overlay.setBackgroundColor(0x55000000);

        int pad = dp(16);

        // Top bar: Close + Title + Preset toggle
        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(pad, pad, pad, dp(8));

        Button closeBtn = createHudButton("Close");
        closeBtn.setOnClickListener(v -> finishWithPlaybackResult());
        topBar.addView(closeBtn);

        TextView titleView = new TextView(this);
        titleView.setText(titleText != null && !titleText.trim().isEmpty() ? titleText.trim() : "Zenkai Native Player");
        titleView.setTextColor(Color.WHITE);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        titleView.setSingleLine(true);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
            0,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            1f
        );
        titleLp.setMargins(dp(12), 0, dp(12), 0);
        topBar.addView(titleView, titleLp);

        presetBtn = createHudButton(formatPresetLabel(activePreset));
        presetBtn.setOnClickListener(v -> {
            cyclePreset();
            scheduleHudAutoHide();
        });
        topBar.addView(presetBtn);

        overlay.addView(
            topBar,
            new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        );

        // Spacer
        View spacer = new View(this);
        spacer.setOnClickListener(v -> toggleHud());
        overlay.addView(spacer, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // Bottom controls: Play/Pause + SeekBar + Time
        LinearLayout bottomBar = new LinearLayout(this);
        bottomBar.setOrientation(LinearLayout.HORIZONTAL);
        bottomBar.setGravity(Gravity.CENTER_VERTICAL);
        bottomBar.setPadding(pad, dp(8), pad, pad);

        playPauseBtn = createHudButton("Pause");
        playPauseBtn.setOnClickListener(v -> {
            togglePlayPause();
            scheduleHudAutoHide();
        });
        bottomBar.addView(playPauseBtn);

        seekBar = new SeekBar(this);
        seekBar.setMax(1000);
        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                if (fromUser && lastKnownDurationSec > 0.0) {
                    double previewSec = (progress / 1000.0) * lastKnownDurationSec;
                    timeView.setText(formatClock(previewSec) + " / " + formatClock(lastKnownDurationSec));
                }
            }

            @Override
            public void onStartTrackingTouch(SeekBar bar) {
                userSeeking = true;
                mainHandler.removeCallbacks(hideHudRunnable);
            }

            @Override
            public void onStopTrackingTouch(SeekBar bar) {
                userSeeking = false;
                ExoPlayer p = player;
                if (p != null && lastKnownDurationSec > 0.0) {
                    long targetMs = (long) ((bar.getProgress() / 1000.0) * lastKnownDurationSec * 1000.0);
                    p.seekTo(Math.max(0L, targetMs));
                }
                scheduleHudAutoHide();
            }
        });
        LinearLayout.LayoutParams seekLp = new LinearLayout.LayoutParams(
            0,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            1f
        );
        seekLp.setMargins(dp(12), 0, dp(12), 0);
        bottomBar.addView(seekBar, seekLp);

        timeView = new TextView(this);
        timeView.setTextColor(Color.WHITE);
        timeView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        timeView.setText("0:00 / 0:00");
        bottomBar.addView(timeView);

        overlay.addView(
            bottomBar,
            new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        );

        return overlay;
    }

    private Button createHudButton(String label) {
        Button btn = new Button(this);
        btn.setText(label);
        btn.setAllCaps(false);
        btn.setTextColor(Color.WHITE);
        btn.setBackgroundColor(0x8814141A);
        btn.setPadding(dp(12), dp(6), dp(12), dp(6));
        btn.setMinimumHeight(dp(36));
        btn.setMinimumWidth(dp(48));
        return btn;
    }

    private void initExoPlayer() {
        Map<String, String> headers = parseHeadersJson(headersJson);
        String userAgent = null;
        Iterator<Map.Entry<String, String>> it = headers.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, String> entry = it.next();
            if ("user-agent".equalsIgnoreCase(entry.getKey())) {
                userAgent = entry.getValue();
                it.remove();
            }
        }

        DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(10_000)
            .setReadTimeoutMs(15_000);
        if (userAgent != null && !userAgent.isEmpty()) {
            httpFactory.setUserAgent(userAgent);
        }
        if (!headers.isEmpty()) {
            httpFactory.setDefaultRequestProperties(headers);
        }

        DefaultDataSource.Factory dataSourceFactory = new DefaultDataSource.Factory(this, httpFactory);

        AudioAttributes audioAttributes = new AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
            .build();
        ExoPlayer exo = new ExoPlayer.Builder(this)
            .setAudioAttributes(audioAttributes, true)
            .setHandleAudioBecomingNoisy(true)
            .build();
        player = exo;

        MediaItem mediaItem = MediaItem.fromUri(Uri.parse(streamUrl.trim()));
        MediaSource mediaSource = isHlsUrl(streamUrl)
            ? new HlsMediaSource.Factory(dataSourceFactory)
                .setAllowChunklessPreparation(true)
                .createMediaSource(mediaItem)
            : new DefaultMediaSourceFactory(dataSourceFactory).createMediaSource(mediaItem);

        exo.addListener(new Player.Listener() {
            @Override
            public void onVideoSizeChanged(@NonNull VideoSize videoSize) {
                if (videoSize.width > 0 && videoSize.height > 0 && renderer != null) {
                    renderer.setVideoSize(
                        videoSize.width,
                        videoSize.height,
                        videoSize.pixelWidthHeightRatio
                    );
                    if (glSurfaceView != null) {
                        glSurfaceView.requestRender();
                    }
                }
            }

            @Override
            public void onPlaybackStateChanged(int playbackState) {
                if (playbackState == Player.STATE_ENDED) {
                    playbackCompleted = true;
                    snapshotPlaybackPosition();
                    finishWithPlaybackResult();
                } else {
                    updatePlayPauseLabel();
                }
            }

            @Override
            public void onIsPlayingChanged(boolean isPlaying) {
                updatePlayPauseLabel();
            }

            @Override
            public void onPlayerError(@NonNull PlaybackException error) {
                if (!playbackErrorShown) {
                    playbackErrorShown = true;
                    String detail = error.getErrorCodeName();
                    Toast.makeText(
                        ZenkaiNativePlayerActivity.this,
                        "Native playback error (" + detail + "). Returning to web player.",
                        Toast.LENGTH_LONG
                    ).show();
                }
                snapshotPlaybackPosition();
                finishWithPlaybackResult();
            }
        });

        if (pendingVideoSurface != null) {
            exo.setVideoSurface(pendingVideoSurface);
        }

        exo.setMediaSource(mediaSource);
        if (startPositionSec > 0.5) {
            exo.seekTo((long) (startPositionSec * 1000.0));
        }
        exo.setPlayWhenReady(true);
        exo.prepare();
        scheduleProgressPoll();
    }

    private void scheduleProgressPoll() {
        mainHandler.removeCallbacks(progressPollRunnable);
        mainHandler.post(progressPollRunnable);
    }

    private void attachSurfaceToPlayer(Surface surface) {
        pendingVideoSurface = surface;
        ExoPlayer exo = player;
        if (exo != null && !released) {
            exo.setVideoSurface(surface);
            if (wasPlayingBeforePause) {
                wasPlayingBeforePause = false;
                exo.play();
            } else if (glSurfaceView != null) {
                glSurfaceView.requestRender();
            }
        }
    }

    private void fetchWeightsAsync() {
        final String base = weightsBaseUrl;
        final String preset = activePreset;
        if (base == null || base.trim().isEmpty() || "off".equals(preset)) {
            return;
        }
        weightExecutor.execute(() -> {
            try {
                Z4kwWeightCache.CacheResult res = Z4kwWeightCache.loadForContext(
                    getApplicationContext(),
                    preset,
                    base
                );
                HyperResOesRenderer r = renderer;
                if (r != null && res != null && res.weights != null) {
                    r.setLoadedWeights(res.weights);
                }
            } catch (Exception ignored) {
                // Shader runs cleanly with analytical HyperRes-2x if weights are offline
            }
        });
    }

    private void togglePlayPause() {
        ExoPlayer exo = player;
        if (exo == null) return;
        if (exo.isPlaying()) {
            exo.pause();
        } else {
            exo.play();
        }
        updatePlayPauseLabel();
    }

    private void updatePlayPauseLabel() {
        if (playPauseBtn == null) return;
        ExoPlayer exo = player;
        boolean playing = exo != null && exo.isPlaying();
        playPauseBtn.setText(playing ? "Pause" : "Play");
    }

    private void cyclePreset() {
        int idx = 0;
        for (int i = 0; i < PRESET_CYCLE.length; i++) {
            if (PRESET_CYCLE[i].equals(activePreset)) {
                idx = i;
                break;
            }
        }
        activePreset = PRESET_CYCLE[(idx + 1) % PRESET_CYCLE.length];
        if (renderer != null) {
            renderer.setPreset(activePreset);
        }
        if (presetBtn != null) {
            presetBtn.setText(formatPresetLabel(activePreset));
        }
        if (glSurfaceView != null) {
            glSurfaceView.requestRender();
        }
        if (!"off".equals(activePreset)) {
            fetchWeightsAsync();
        }
    }

    private String formatPresetLabel(String preset) {
        return "HyperRes: " + preset;
    }

    private void toggleHud() {
        setHudVisible(!hudVisible);
        if (hudVisible) {
            scheduleHudAutoHide();
        }
    }

    private void setHudVisible(boolean visible) {
        hudVisible = visible;
        if (hudContainer != null) {
            hudContainer.setVisibility(visible ? View.VISIBLE : View.GONE);
        }
        if (!visible) {
            mainHandler.removeCallbacks(hideHudRunnable);
        }
    }

    private void scheduleHudAutoHide() {
        mainHandler.removeCallbacks(hideHudRunnable);
        mainHandler.postDelayed(hideHudRunnable, HUD_AUTO_HIDE_MS);
    }

    private void updateProgressUi() {
        snapshotPlaybackPosition();
        if (timeView != null) {
            timeView.setText(
                formatClock(lastKnownPositionSec) + " / " + formatClock(lastKnownDurationSec)
            );
        }
        if (seekBar != null && !userSeeking && lastKnownDurationSec > 0.0) {
            int progress = (int) Math.round(
                Math.min(1.0, Math.max(0.0, lastKnownPositionSec / lastKnownDurationSec)) * 1000.0
            );
            seekBar.setProgress(progress);
        }
    }

    private void snapshotPlaybackPosition() {
        ExoPlayer exo = player;
        if (exo == null) return;
        int state = exo.getPlaybackState();
        if (state != Player.STATE_READY && state != Player.STATE_ENDED) {
            return;
        }
        long posMs = exo.getCurrentPosition();
        long durMs = exo.getDuration();
        if (posMs >= 0L) {
            lastKnownPositionSec = posMs / 1000.0;
        }
        if (durMs > 0L) {
            lastKnownDurationSec = durMs / 1000.0;
        }
    }

    private void finishWithPlaybackResult() {
        snapshotPlaybackPosition();
        Intent result = new Intent();
        result.putExtra(RESULT_POSITION_SEC, lastKnownPositionSec);
        result.putExtra(RESULT_DURATION_SEC, lastKnownDurationSec);
        result.putExtra(RESULT_COMPLETED, playbackCompleted);
        setResult(RESULT_OK, result);
        finish();
    }

    @Override
    protected void onResume() {
        super.onResume();
        hideSystemBars();
        if (glSurfaceView != null) {
            glSurfaceView.onResume();
        }
        scheduleProgressPoll();
    }

    @Override
    protected void onPause() {
        mainHandler.removeCallbacks(progressPollRunnable);
        mainHandler.removeCallbacks(hideHudRunnable);
        snapshotPlaybackPosition();
        if (player != null) {
            wasPlayingBeforePause = player.isPlaying() || player.getPlayWhenReady();
            player.pause();
            player.clearVideoSurface();
        }
        pendingVideoSurface = null;
        if (glSurfaceView != null) {
            glSurfaceView.onPause();
        }
        if (isFinishing()) {
            releaseResources();
        }
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        releaseResources();
        weightExecutor.shutdownNow();
        super.onDestroy();
    }

    private void releaseResources() {
        if (released) return;
        released = true;
        mainHandler.removeCallbacks(progressPollRunnable);
        mainHandler.removeCallbacks(hideHudRunnable);

        ExoPlayer exo = player;
        player = null;
        if (exo != null) {
            try {
                exo.clearVideoSurface();
                exo.stop();
                exo.release();
            } catch (Exception ignored) {
                /* Already released */
            }
        }
        pendingVideoSurface = null;

        final HyperResOesRenderer r = renderer;
        final GLSurfaceView view = glSurfaceView;
        renderer = null;
        glSurfaceView = null;
        if (r != null) {
            if (view != null) {
                try {
                    view.queueEvent(r::releaseOnGlThread);
                } catch (Exception ignored) {
                    /* GL thread already stopped */
                }
            }
            r.releaseSurfaceObjectsOnly();
        }
    }

    private void hideSystemBars() {
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setSystemBarsBehavior(
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            );
            controller.hide(WindowInsetsCompat.Type.systemBars());
        }
    }

    private boolean supportsOpenGlEs3() {
        try {
            ActivityManager am = (ActivityManager) getSystemService(ACTIVITY_SERVICE);
            if (am != null) {
                ConfigurationInfo info = am.getDeviceConfigurationInfo();
                return info != null && info.reqGlEsVersion >= 0x30000;
            }
        } catch (Exception ignored) {
            /* Fall back to GLES 2.0 */
        }
        return false;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private static boolean isHlsUrl(String url) {
        if (url == null) return false;
        String lower = url.toLowerCase(Locale.US);
        if (
            lower.contains(".m3u8") ||
            lower.contains("format=m3u8") ||
            lower.contains("/hls/") ||
            lower.contains("playlist=1")
        ) {
            return true;
        }
        try {
            String decoded = URLDecoder.decode(url, "UTF-8").toLowerCase(Locale.US);
            return (
                decoded.contains(".m3u8") ||
                decoded.contains("format=m3u8") ||
                decoded.contains("/hls/") ||
                decoded.contains("playlist=1")
            );
        } catch (Exception ignored) {
            return false;
        }
    }

    private static Map<String, String> parseHeadersJson(String raw) {
        Map<String, String> headers = new HashMap<>();
        if (raw == null || raw.trim().isEmpty()) {
            return headers;
        }
        try {
            JSONObject obj = new JSONObject(raw);
            Iterator<String> keys = obj.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                String v = obj.optString(k, null);
                if (k != null && !k.trim().isEmpty() && v != null && !v.isEmpty()) {
                    headers.put(k.trim(), v);
                }
            }
        } catch (Exception ignored) {
            /* Ignore malformed header JSON */
        }
        return headers;
    }

    private static String formatClock(double seconds) {
        long total = Math.max(0L, Math.round(seconds));
        long hrs = total / 3600L;
        long mins = (total % 3600L) / 60L;
        long secs = total % 60L;
        if (hrs > 0L) {
            return String.format(Locale.US, "%d:%02d:%02d", hrs, mins, secs);
        }
        return String.format(Locale.US, "%d:%02d", mins, secs);
    }
}
