package app.otaku.anime;

import android.Manifest;
import android.app.ActivityManager;
import android.app.DownloadManager;
import android.app.PendingIntent;
import android.app.PictureInPictureParams;
import android.app.RemoteAction;
import android.app.UiModeManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.PowerManager;
import android.util.Rational;
import android.view.Display;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.URLUtil;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.SystemBarStyle;
import androidx.annotation.NonNull;
import androidx.annotation.RequiresApi;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeWebViewClient;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends BridgeActivity {

    private static final String ACTION_PIP_CONTROL = "app.otaku.anime.PIP_CONTROL";
    private static final String EXTRA_PIP_CONTROL_TYPE = "control_type";
    private static final int PIP_CONTROL_TOGGLE_PLAY = 1;
    private static final int PIP_CONTROL_FORWARD_10 = 2;
    private static final int PIP_CONTROL_SKIP_INTRO = 3;
    private static final String PREFS_RECOVERY = "zenkai_webview_recovery";
    private static final String KEY_RECOVERY_URL = "pending_recovery_url";
    private static final String KEY_RECOVERY_TIMESTAMP_SEC = "pending_recovery_timestamp_sec";
    private static final String KEY_RECOVERY_COUNT = "render_recovery_count";
    private static final String KEY_RECOVERY_WINDOW_MS = "render_recovery_window_ms";
    private static final long RENDER_RECOVERY_WINDOW_MS = 60_000L;
    private static final int MAX_RENDER_RECOVERIES_PER_WINDOW = 3;
    private static final long SPLASH_FAILSAFE_TIMEOUT_MS = 700L;
    private static final long MIN_MEM_OFFSCREEN_PRERASTER_BYTES = 3_758_096_384L; // 3.5 GiB
    private static final long MIN_MEM_HIGH_REFRESH_BYTES = 6_442_450_944L; // 6.0 GiB
    private static final long THERMAL_HEADROOM_ACTIVE_POLL_INTERVAL_MS = 10_000L;
    private static final int THERMAL_HEADROOM_FORECAST_SECONDS = 5;

    private View customFullscreenView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private int savedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;

    private volatile boolean pipPlaying = false;
    private volatile boolean pipHasSkipIntro = false;
    private volatile boolean onWatchRoute = false;
    private volatile boolean inPipMode = false;
    private volatile boolean wasInPipMode = false;
    private volatile boolean inlineVideoPlaying = false;
    private volatile boolean audioOnlyActive = false;
    private volatile String lastAppUrl = null;
    private volatile long lastPlaybackTimestampSec = 0L;
    private volatile long pendingRecoveryTimestampSec = 0L;
    private volatile boolean renderRecoveryInProgress = false;
    private volatile boolean firstPaintReady = false;
    private volatile boolean windowBackgroundCleared = false;
    private boolean pipReceiverRegistered = false;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService thermalExecutor = Executors.newSingleThreadExecutor();
    private final Runnable splashFailsafeRunnable = this::markFirstPaintReady;
    private volatile boolean thermalPollingActive = false;
    private volatile boolean activityResumed = false;
    private volatile boolean suppressNextUserLeavePip = false;
    private final Runnable thermalHeadroomPollRunnable = new Runnable() {
        @Override
        public void run() {
            try {
                if (!thermalPollingActive || !activityResumed || isFinishing() || isDestroyed()) {
                    return;
                }
                if (!inlineVideoPlaying && customFullscreenView == null) {
                    stopPlaybackThermalPolling();
                    return;
                }
                dispatchThermalTelemetryToWebViewAsync(-1);
                if (thermalPollingActive && activityResumed) {
                    mainHandler.postDelayed(this, THERMAL_HEADROOM_ACTIVE_POLL_INTERVAL_MS);
                }
            } catch (Throwable ignored) {
                /* Guard thermal poll tick against OEM quirks */
                thermalPollingActive = false;
            }
        }
    };

    private int lastInsetTopPx = -1;
    private int lastInsetBottomPx = -1;
    private int lastInsetLeftPx = -1;
    private int lastInsetRightPx = -1;
    private String lastAppliedInsetJs = null;
    private String lastInjectedInsetJs = null;
    private long cachedTotalMemBytes = -1L;
    private Object thermalStatusListener;

    private final BroadcastReceiver pipControlReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || !ACTION_PIP_CONTROL.equals(intent.getAction())) return;
            int type = intent.getIntExtra(EXTRA_PIP_CONTROL_TYPE, -1);
            final String actionName;
            if (type == PIP_CONTROL_TOGGLE_PLAY) {
                actionName = "toggle-play";
            } else if (type == PIP_CONTROL_FORWARD_10) {
                actionName = "forward-10";
            } else if (type == PIP_CONTROL_SKIP_INTRO) {
                actionName = "skip-intro";
            } else {
                return;
            }
            dispatchPipActionToWebView(actionName);
        }
    };

    private void handleNativeBridgeMessage(
        String rawPayload,
        JavaScriptReplyProxy replyProxy
    ) {
        if (rawPayload == null || rawPayload.isEmpty()) return;
        try {
            JSONObject msg = new JSONObject(rawPayload);
            String type = msg.optString("type", "");
            if ("updateState".equals(type)) {
                boolean hasWatchRoute = msg.has("watchRoute");
                boolean nextWatchRoute = hasWatchRoute
                    ? msg.optBoolean("watchRoute", false)
                    : onWatchRoute;
                boolean playing = msg.optBoolean("playing", false) && nextWatchRoute;
                boolean hasSkipIntro = playing && msg.optBoolean("hasSkipIntro", false);
                if (
                    pipPlaying != playing ||
                    pipHasSkipIntro != hasSkipIntro ||
                    onWatchRoute != nextWatchRoute
                ) {
                    onWatchRoute = nextWatchRoute;
                    pipPlaying = playing;
                    pipHasSkipIntro = hasSkipIntro;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        runOnUiThread(this::updateLivePipParamsIfNeeded);
                    }
                }
            } else if ("notifyFirstPaint".equals(type)) {
                markFirstPaintReady();
            } else if ("setVideoPlaybackActive".equals(type)) {
                boolean active = msg.optBoolean("active", false);
                if (inlineVideoPlaying != active) {
                    inlineVideoPlaying = active;
                    runOnUiThread(() -> {
                        if (active || customFullscreenView != null) {
                            resetPreferredRefreshRate();
                            startPlaybackThermalPolling();
                        } else {
                            stopPlaybackThermalPolling();
                            applyPreferredHighRefreshRate();
                        }
                    });
                }
            } else if ("updatePlaybackTimestamp".equals(type)) {
                long sec = Math.max(0L, Math.round(msg.optDouble("timestampSec", 0.0)));
                lastPlaybackTimestampSec = sec;
            } else if ("getLocalProxyConfig".equals(type)) {
                if (replyProxy != null) {
                    LocalMediaProxyServer server = ZenkaiApplication.ensureLocalMediaProxyRunning();
                    if (server != null && server.isRunning()) {
                        JSONObject reply = new JSONObject();
                        reply.put("type", "localProxyConfig");
                        reply.put("baseUrl", server.getBaseUrl());
                        reply.put("token", server.getAuthToken());
                        replyProxy.postMessage(reply.toString());
                    }
                }
            } else if ("setAudioOnlyForegroundService".equals(type)) {
                boolean active = msg.optBoolean("active", false);
                String title = msg.optString("title", "Zenkai Audio-Only Playback");
                boolean changed = audioOnlyActive != active;
                audioOnlyActive = active;
                runOnUiThread(() -> {
                    updateWebViewRendererPriority(active);
                    if (active) {
                        ZenkaiAudioPlaybackService.startAudioService(MainActivity.this, title);
                    } else {
                        ZenkaiAudioPlaybackService.stopAudioService(MainActivity.this);
                    }
                    if (changed && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        updateLivePipParamsIfNeeded();
                    }
                });
            }
        } catch (Throwable ignored) {
            /* Ignore malformed bridge messages */
        }
    }

    private void updateWebViewRendererPriority(boolean keepAliveInBackground) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        if (bridge == null || bridge.getWebView() == null) return;
        try {
            bridge.getWebView().setRendererPriorityPolicy(
                WebView.RENDERER_PRIORITY_IMPORTANT,
                !keepAliveInBackground
            );
        } catch (Throwable ignored) {
            /* Ignore OEM renderer priority quirks */
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        try {
            SplashScreen splashScreen = SplashScreen.installSplashScreen(this);
            splashScreen.setKeepOnScreenCondition(() -> !firstPaintReady);
            mainHandler.postDelayed(splashFailsafeRunnable, SPLASH_FAILSAFE_TIMEOUT_MS);
        } catch (Throwable ignored) {
            /* Guard SplashScreen installation against OEM quirks */
            firstPaintReady = true;
        }

        registerPlugin(ZenkaiUpdaterPlugin.class);
        registerPlugin(ZenkaiDownloaderPlugin.class);
        registerPlugin(ZenkaiNotificationsPlugin.class);
        registerPlugin(ZenkaiSpeechPlugin.class);
        registerPlugin(CommuteSyncPlugin.class);
        registerPlugin(ZenkaiNativePolishPlugin.class);
        registerPlugin(ZenkaiNativePlayerPlugin.class);
        super.onCreate(savedInstanceState);
        try {
            EdgeToEdge.enable(
                this,
                SystemBarStyle.dark(Color.TRANSPARENT),
                SystemBarStyle.dark(Color.TRANSPARENT)
            );
        } catch (Throwable ignored) {
            /* Guard EdgeToEdge initialization against OEM quirks */
        }
        try {
            applyPreferredHighRefreshRate();
        } catch (Throwable ignored) {
            /* Guard refresh-rate negotiation against OEM quirks */
        }
        try {
            ZenkaiNativePolishPlugin.captureDeepLinkIntent(this, getIntent());
        } catch (Throwable ignored) {
            /* Guard deep-link intent capture against OEM quirks */
        }
        try {
            hardenWebView();
        } catch (Throwable ignored) {
            /* Guard startup hook against OEM/WebView quirks */
        }
        try {
            installEdgeToEdgeInsetsBridge();
        } catch (Throwable ignored) {
            /* Guard inset bridge against OEM/WebView quirks */
        }
        try {
            restorePendingRecoveryUrlIfNeeded();
        } catch (Throwable ignored) {
            /* Guard startup hook against recovery state errors */
        }
        try {
            registerPipControlReceiver();
        } catch (Throwable ignored) {
            /* Guard startup hook against receiver registration errors */
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                updateLivePipParamsIfNeeded();
            }
        } catch (Throwable ignored) {
            /* Guard initial PiP param reset against OEM quirks */
        }
        try {
            registerThermalStatusListener();
        } catch (Throwable ignored) {
            /* Guard startup hook against OEM thermal listener restrictions */
        }
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (customFullscreenView != null) {
                    exitCustomFullscreen();
                    return;
                }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        });
        try {
            ZenkaiApplication.ensureLocalMediaProxyRunning();
        } catch (Throwable ignored) {
            /* Fall back cleanly to hosted /api/media relay if loopback bind fails */
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        activityResumed = true;
        suppressNextUserLeavePip = false;
        if (!inPipMode) {
            wasInPipMode = false;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                updateLivePipParamsIfNeeded();
            } catch (Throwable ignored) {
                /* Guard PiP param sync on resume against OEM quirks */
            }
        }
        if (customFullscreenView == null && !inlineVideoPlaying) {
            try {
                applyPreferredHighRefreshRate();
            } catch (Throwable ignored) {
                /* Guard refresh-rate negotiation on resume against OEM quirks */
            }
        } else {
            try {
                startPlaybackThermalPolling();
            } catch (Throwable ignored) {
                /* Guard thermal polling start on resume against OEM quirks */
            }
        }
    }

    @Override
    public void onPause() {
        activityResumed = false;
        try {
            stopPlaybackThermalPolling();
        } catch (Throwable ignored) {
            /* Ignore thermal polling stop errors */
        }
        super.onPause();
    }

    @Override
    public void onPictureInPictureModeChanged(
        boolean isInPictureInPictureMode,
        @NonNull Configuration newConfig
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        inPipMode = isInPictureInPictureMode;
        dispatchPipModeToWebView(isInPictureInPictureMode);
        if (isInPictureInPictureMode) {
            wasInPipMode = true;
            try {
                updateLivePipParamsIfNeeded();
            } catch (Throwable ignored) {
                /* Guard PiP param update against OEM quirks */
            }
        } else {
            // Force a clean WebView relayout and inset re-application when returning
            // to fullscreen so the viewport never sticks in the top-left corner.
            try {
                View contentRoot = findViewById(android.R.id.content);
                if (contentRoot != null) {
                    ViewCompat.requestApplyInsets(contentRoot);
                }
                if (bridge != null && bridge.getWebView() != null) {
                    WebView webView = bridge.getWebView();
                    webView.requestLayout();
                    webView.invalidate();
                }
                applyCachedInsetsToWebView(true);
                updateLivePipParamsIfNeeded();
            } catch (Throwable ignored) {
                /* Guard PiP exit layout restoration against OEM quirks */
            }
        }
    }

    @Override
    public void onStop() {
        super.onStop();
        // When user dismisses PiP window (clicks X / swipes away), Android exits PiP
        // and immediately stops the Activity without resuming it. Pause playback cleanly.
        if (wasInPipMode && !inPipMode && !audioOnlyActive) {
            wasInPipMode = false;
            dispatchPipActionToWebView("pip-dismissed");
        }
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (level >= TRIM_MEMORY_RUNNING_LOW) {
            trimWebViewMemory("trim_" + level);
        }
    }

    @Override
    public void onLowMemory() {
        super.onLowMemory();
        trimWebViewMemory("low_memory");
    }

    private void trimWebViewMemory(String reason) {
        runOnUiThread(() -> {
            if (bridge == null || bridge.getWebView() == null) return;
            try {
                bridge.getWebView().clearCache(false);
                bridge.getWebView().evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('zenkai:memory-pressure',{detail:{reason:'" +
                    reason +
                    "'}}));",
                    null
                );
            } catch (Throwable ignored) {
                /* Ignore WebView state errors during memory trim */
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        try {
            ZenkaiNativePolishPlugin.captureDeepLinkIntent(this, intent);
        } catch (Throwable ignored) {
            /* Guard deep-link capture against OEM intent quirks */
        }
    }

    @Override
    public void onDestroy() {
        activityResumed = false;
        try {
            stopPlaybackThermalPolling();
        } catch (Throwable ignored) {
            /* Ignore thermal polling stop errors */
        }
        try {
            thermalExecutor.shutdownNow();
        } catch (Throwable ignored) {
            /* Ignore thermal executor shutdown errors */
        }
        try {
            mainHandler.removeCallbacks(splashFailsafeRunnable);
        } catch (Throwable ignored) {
            /* Ignore handler cleanup errors */
        }
        try {
            unregisterPipControlReceiver();
        } catch (Throwable ignored) {
            /* Ignore teardown errors */
        }
        try {
            unregisterThermalStatusListener();
        } catch (Throwable ignored) {
            /* Ignore teardown errors */
        }
        // Keep LocalMediaProxyServer alive across Activity recreation via ZenkaiApplication.
        if (isFinishing()) {
            try {
                ZenkaiAudioPlaybackService.stopAudioService(this);
            } catch (Throwable ignored) {
                /* Ignore audio service stop errors */
            }
        }
        super.onDestroy();
    }

    private void markFirstPaintReady() {
        if (!firstPaintReady) {
            firstPaintReady = true;
            mainHandler.removeCallbacks(splashFailsafeRunnable);
        }
        if (!windowBackgroundCleared) {
            windowBackgroundCleared = true;
            runOnUiThread(() -> {
                try {
                    if (getWindow() != null) {
                        getWindow().setBackgroundDrawable(null);
                    }
                } catch (Throwable ignored) {
                    /* Guard against OEM window decor quirks */
                }
            });
        }
    }

    private long getTotalMemoryBytes() {
        if (cachedTotalMemBytes >= 0L) {
            return cachedTotalMemBytes;
        }
        try {
            ActivityManager am = (ActivityManager) getSystemService(ACTIVITY_SERVICE);
            if (am != null) {
                ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
                am.getMemoryInfo(mi);
                if (mi.totalMem > 0L) {
                    cachedTotalMemBytes = mi.totalMem;
                    return cachedTotalMemBytes;
                }
            }
        } catch (Throwable ignored) {
            /* Fall back to 0 when MemoryInfo is unavailable */
        }
        cachedTotalMemBytes = 0L;
        return cachedTotalMemBytes;
    }

    @RequiresApi(api = Build.VERSION_CODES.Q)
    private int readThermalStatusApi29() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                return pm.getCurrentThermalStatus();
            }
        } catch (Throwable ignored) {
            /* Ignore OEM PowerManager restrictions */
        }
        return -1;
    }

    @RequiresApi(api = Build.VERSION_CODES.R)
    private float readThermalHeadroomApi30() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                float headroom = pm.getThermalHeadroom(THERMAL_HEADROOM_FORECAST_SECONDS);
                if (!Float.isNaN(headroom) && !Float.isInfinite(headroom) && headroom >= 0f) {
                    return headroom;
                }
            }
        } catch (Throwable ignored) {
            /* Ignore OEM PowerManager headroom restrictions */
        }
        return -1f;
    }

    private void registerThermalStatusListener() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            registerThermalStatusListenerApi29();
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.Q)
    private void registerThermalStatusListenerApi29() {
        if (thermalStatusListener != null) return;
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm == null) return;
            PowerManager.OnThermalStatusChangedListener listener =
                status -> dispatchThermalTelemetryToWebViewAsync(status);
            pm.addThermalStatusListener(listener);
            thermalStatusListener = listener;
        } catch (Throwable ignored) {
            /* Ignore OEM PowerManager listener registration restrictions */
        }
    }

    private void unregisterThermalStatusListener() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            unregisterThermalStatusListenerApi29();
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.Q)
    private void unregisterThermalStatusListenerApi29() {
        Object listener = thermalStatusListener;
        thermalStatusListener = null;
        if (!(listener instanceof PowerManager.OnThermalStatusChangedListener)) return;
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                pm.removeThermalStatusListener(
                    (PowerManager.OnThermalStatusChangedListener) listener
                );
            }
        } catch (Throwable ignored) {
            /* Ignore listener already removed */
        }
    }

    private void startPlaybackThermalPolling() {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                return;
            }
            if (!activityResumed || (!inlineVideoPlaying && customFullscreenView == null)) {
                return;
            }
            if (thermalPollingActive) {
                return;
            }
            thermalPollingActive = true;
            mainHandler.removeCallbacks(thermalHeadroomPollRunnable);
            // Poll immediately on playback start to eliminate the 15-30s thermal blind spot,
            // then continue at 10s cadence (respecting Android 11-13 PowerManager headroom rate limit).
            mainHandler.post(thermalHeadroomPollRunnable);
        } catch (Throwable ignored) {
            /* Guard thermal headroom poller scheduling against OEM quirks */
            thermalPollingActive = false;
        }
    }

    private void stopPlaybackThermalPolling() {
        thermalPollingActive = false;
        try {
            mainHandler.removeCallbacks(thermalHeadroomPollRunnable);
        } catch (Throwable ignored) {
            /* Ignore handler cleanup errors */
        }
    }

    private void dispatchThermalTelemetryToWebViewAsync(final int knownThermalStatus) {
        if (!activityResumed || isFinishing() || isDestroyed()) {
            return;
        }
        try {
            thermalExecutor.execute(() -> {
                if (!activityResumed || isFinishing() || isDestroyed()) {
                    return;
                }
                final int thermalStatus = knownThermalStatus >= 0
                    ? knownThermalStatus
                    : (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? readThermalStatusApi29() : -1);
                final float thermalHeadroom = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                    ? readThermalHeadroomApi30()
                    : -1f;
                final boolean headroomNaN =
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && thermalHeadroom < 0f;
                dispatchThermalTelemetryToWebView(thermalStatus, thermalHeadroom, headroomNaN);
            });
        } catch (Throwable ignored) {
            /* Executor already shut down during Activity teardown */
        }
    }

    private void dispatchThermalTelemetryToWebView(
        final int thermalStatus,
        final float thermalHeadroom,
        final boolean headroomNaN
    ) {
        runOnUiThread(() -> {
            try {
                if (
                    !activityResumed ||
                    isFinishing() ||
                    isDestroyed() ||
                    bridge == null ||
                    bridge.getWebView() == null
                ) {
                    return;
                }
                StringBuilder js = new StringBuilder(260);
                js.append("(function(){var t=window.__ZENKAI_ANDROID_TELEMETRY__||{};");
                if (thermalStatus >= 0) {
                    js.append("t.thermalStatus=").append(thermalStatus).append(";");
                }
                if (thermalHeadroom >= 0f) {
                    js.append("t.thermalHeadroom=")
                        .append(String.format(Locale.US, "%.3f", thermalHeadroom))
                        .append(";t.thermalHeadroomForecastSec=")
                        .append(THERMAL_HEADROOM_FORECAST_SECONDS)
                        .append(";t.headroomNaN=false;");
                } else if (headroomNaN) {
                    js.append("t.thermalHeadroom=null;t.thermalHeadroomForecastSec=")
                        .append(THERMAL_HEADROOM_FORECAST_SECONDS)
                        .append(";t.headroomNaN=true;");
                }
                js.append("window.__ZENKAI_ANDROID_TELEMETRY__=t;");
                js.append("window.dispatchEvent(new CustomEvent('zenkai:android-thermal',{detail:{");
                boolean first = true;
                if (thermalStatus >= 0) {
                    js.append("thermalStatus:").append(thermalStatus);
                    first = false;
                }
                if (thermalHeadroom >= 0f) {
                    if (!first) js.append(",");
                    js.append("thermalHeadroom:")
                        .append(String.format(Locale.US, "%.3f", thermalHeadroom))
                        .append(",thermalHeadroomForecastSec:")
                        .append(THERMAL_HEADROOM_FORECAST_SECONDS)
                        .append(",headroomNaN:false");
                } else if (headroomNaN) {
                    if (!first) js.append(",");
                    js.append("thermalHeadroom:null,thermalHeadroomForecastSec:")
                        .append(THERMAL_HEADROOM_FORECAST_SECONDS)
                        .append(",headroomNaN:true");
                }
                js.append("}}));})();");
                bridge.getWebView().evaluateJavascript(js.toString(), null);
            } catch (Throwable ignored) {
                /* Guard thermal event dispatch against destroyed WebView or OEM quirks */
            }
        });
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    private Boolean readCrossWindowBlurEnabledApi31() {
        try {
            WindowManager wm = getWindowManager();
            if (wm != null) {
                return wm.isCrossWindowBlurEnabled();
            }
        } catch (Throwable ignored) {
            /* Ignore OEM WindowManager restrictions */
        }
        return null;
    }

    private void injectNativeHardwareTelemetry(WebView view) {
        if (view == null) return;
        try {
            long totalMemBytes = getTotalMemoryBytes();
            double totalMemGb = totalMemBytes > 0L ? (totalMemBytes / 1073741824.0) : 0.0;
            int thermalStatus = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                ? readThermalStatusApi29()
                : -1;
            float thermalHeadroom = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                ? readThermalHeadroomApi30()
                : -1f;
            Boolean crossWindowBlur = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                ? readCrossWindowBlurEnabledApi31()
                : null;

            StringBuilder js = new StringBuilder(240);
            js.append("window.__ZENKAI_ANDROID_TELEMETRY__={totalMemBytes:");
            js.append(totalMemBytes);
            js.append(",totalMemGb:");
            js.append(String.format(Locale.US, "%.2f", totalMemGb));
            if (thermalStatus >= 0) {
                js.append(",thermalStatus:").append(thermalStatus);
            }
            if (thermalHeadroom >= 0f) {
                js.append(",thermalHeadroom:")
                    .append(String.format(Locale.US, "%.3f", thermalHeadroom));
            }
            if (crossWindowBlur != null) {
                js.append(",crossWindowBlurEnabled:").append(crossWindowBlur ? "true" : "false");
            }
            js.append("};");
            LocalMediaProxyServer proxy = ZenkaiApplication.getSharedLocalMediaProxy();
            if (proxy != null && proxy.isRunning()) {
                js.append("window.__ZENKAI_LOCAL_PROXY__={baseUrl:\"");
                js.append(proxy.getBaseUrl());
                js.append("\",token:\"");
                js.append(proxy.getAuthToken());
                js.append("\"};");
            }
            long recoveryTs = pendingRecoveryTimestampSec;
            if (recoveryTs > 0L) {
                pendingRecoveryTimestampSec = 0L;
                js.append("window.__ZENKAI_RECOVERY_TIMESTAMP_SEC__=").append(recoveryTs).append(";");
                js.append("window.__ZENKAI_RENDER_RECOVERY__={timestampSec:").append(recoveryTs).append("};");
            }
            view.evaluateJavascript(js.toString(), null);
        } catch (Throwable ignored) {
            /* Guard telemetry injection against destroyed WebView or OEM quirks */
        }
    }

    private void applyPreferredHighRefreshRate() {
        // Gate 90/120Hz preferredDisplayModeId lock on >= 6 GiB RAM and yield during video playback.
        if (inlineVideoPlaying || customFullscreenView != null) {
            return;
        }
        long totalMem = getTotalMemoryBytes();
        if (totalMem < MIN_MEM_HIGH_REFRESH_BYTES) {
            return;
        }
        try {
            Display display = resolveCurrentDisplay();
            if (display == null) return;
            Display.Mode currentMode = display.getMode();
            Display.Mode[] supportedModes = display.getSupportedModes();
            if (currentMode == null || supportedModes == null || supportedModes.length == 0) {
                return;
            }
            int targetWidth = currentMode.getPhysicalWidth();
            int targetHeight = currentMode.getPhysicalHeight();
            Display.Mode bestMode = currentMode;
            for (Display.Mode candidate : supportedModes) {
                if (
                    candidate.getPhysicalWidth() == targetWidth &&
                    candidate.getPhysicalHeight() == targetHeight &&
                    candidate.getRefreshRate() > bestMode.getRefreshRate()
                ) {
                    bestMode = candidate;
                }
            }
            WindowManager.LayoutParams lp = getWindow() != null ? getWindow().getAttributes() : null;
            if (lp != null && lp.preferredDisplayModeId != bestMode.getModeId()) {
                lp.preferredDisplayModeId = bestMode.getModeId();
                getWindow().setAttributes(lp);
            }
        } catch (Throwable ignored) {
            /* Fall back to system default display mode on restricted devices */
        }
    }

    private void resetPreferredRefreshRate() {
        try {
            if (getWindow() == null) return;
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            if (lp != null && lp.preferredDisplayModeId != 0) {
                lp.preferredDisplayModeId = 0;
                getWindow().setAttributes(lp);
            }
        } catch (Throwable ignored) {
            /* Ignore display mode reset errors */
        }
    }

    private Display resolveCurrentDisplay() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Display display = getDisplay();
                if (display != null) return display;
            }
            WindowManager wm = getWindowManager();
            if (wm != null) {
                //noinspection deprecation
                return wm.getDefaultDisplay();
            }
        } catch (Throwable ignored) {
            /* Ignore OEM display query quirks */
        }
        return null;
    }

    private void installEdgeToEdgeInsetsBridge() {
        View contentRoot = findViewById(android.R.id.content);
        if (contentRoot == null) return;
        ViewCompat.setOnApplyWindowInsetsListener(contentRoot, (view, windowInsets) -> {
            Insets systemAndCutout = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());

            // Keep full-bleed edge-to-edge when keyboard is hidden, and resize cleanly
            // when the soft keyboard (IME) is visible on API 24-35.
            if (view.getPaddingBottom() != ime.bottom) {
                view.setPadding(0, 0, 0, ime.bottom);
            }

            pushInsetsToWebViewIfChanged(
                systemAndCutout.top,
                systemAndCutout.bottom,
                systemAndCutout.left,
                systemAndCutout.right
            );
            return windowInsets;
        });
        ViewCompat.requestApplyInsets(contentRoot);
    }

    private void pushInsetsToWebViewIfChanged(int topPx, int bottomPx, int leftPx, int rightPx) {
        if (
            topPx == lastInsetTopPx &&
            bottomPx == lastInsetBottomPx &&
            leftPx == lastInsetLeftPx &&
            rightPx == lastInsetRightPx
        ) {
            return;
        }
        lastInsetTopPx = topPx;
        lastInsetBottomPx = bottomPx;
        lastInsetLeftPx = leftPx;
        lastInsetRightPx = rightPx;

        float density = getResources().getDisplayMetrics().density;
        if (density <= 0f) density = 1f;
        float topCss = topPx / density;
        float bottomCss = bottomPx / density;
        float leftCss = leftPx / density;
        float rightCss = rightPx / density;

        lastAppliedInsetJs = String.format(
            Locale.US,
            "(function(){var r=document.documentElement;if(!r)return;var s=r.style;" +
            "s.setProperty('--zenkai-inset-top','%.2fpx');" +
            "s.setProperty('--zenkai-inset-bottom','%.2fpx');" +
            "s.setProperty('--zenkai-inset-left','%.2fpx');" +
            "s.setProperty('--zenkai-inset-right','%.2fpx');})();",
            topCss,
            bottomCss,
            leftCss,
            rightCss
        );
        applyCachedInsetsToWebView();
    }

    private void applyCachedInsetsToWebView() {
        applyCachedInsetsToWebView(false);
    }

    private void applyCachedInsetsToWebView(boolean force) {
        final String js = lastAppliedInsetJs;
        if (js == null || bridge == null || bridge.getWebView() == null) return;
        if (!force && js.equals(lastInjectedInsetJs)) return;
        lastInjectedInsetJs = js;
        try {
            bridge.getWebView().evaluateJavascript(js, null);
        } catch (Throwable ignored) {
            /* Guard against WebView destroyed during inset dispatch */
        }
    }

    private void registerPipControlReceiver() {
        if (pipReceiverRegistered) return;
        IntentFilter filter = new IntentFilter(ACTION_PIP_CONTROL);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(pipControlReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                ContextCompat.registerReceiver(
                    this,
                    pipControlReceiver,
                    filter,
                    ContextCompat.RECEIVER_NOT_EXPORTED
                );
            }
            pipReceiverRegistered = true;
        } catch (Throwable ignored) {
            /* Fallback gracefully if receiver registration fails */
        }
    }

    private void unregisterPipControlReceiver() {
        if (!pipReceiverRegistered) return;
        try {
            unregisterReceiver(pipControlReceiver);
        } catch (Throwable ignored) {
            /* Receiver already unregistered */
        }
        pipReceiverRegistered = false;
    }

    private void dispatchPipActionToWebView(final String actionName) {
        runOnUiThread(() -> {
            if (bridge == null || bridge.getWebView() == null) return;
            String js =
                "window.dispatchEvent(new CustomEvent('zenkai:pip-action',{detail:{action:'" +
                actionName +
                "'}}));";
            bridge.getWebView().evaluateJavascript(js, null);
        });
    }

    private void dispatchPipModeToWebView(final boolean active) {
        runOnUiThread(() -> {
            if (bridge == null || bridge.getWebView() == null) return;
            final String flag = active ? "true" : "false";
            final String js =
                "(function(){window.__ZENKAI_PIP__=" +
                flag +
                ";var r=document.documentElement;if(r){r.classList.toggle('zenkai-android-pip'," +
                flag +
                ");if(" +
                flag +
                "){r.setAttribute('data-android-pip','true');try{window.scrollTo(0,0);}catch(e){}}else{r.removeAttribute('data-android-pip');}}" +
                "window.dispatchEvent(new CustomEvent('zenkai:pip-mode',{detail:{active:" +
                flag +
                "}}));" +
                "try{window.dispatchEvent(new Event('resize'));}catch(e){}" +
                "})();";
            try {
                bridge.getWebView().evaluateJavascript(js, null);
            } catch (Throwable ignored) {
                /* Guard against WebView teardown or OEM JS bridge errors */
            }
        });
    }

    private Rect computePipSourceRectHint() {
        // Only supply a sourceRectHint for a true fullscreen custom view. For inline WebView
        // playback, the page layout transitions to full-viewport video on PiP entry, so passing
        // a centered rect of the portrait WebView would crop into non-video UI (episode synopsis).
        View target = customFullscreenView;
        if (target == null) return null;
        Rect visible = new Rect();
        if (!target.getGlobalVisibleRect(visible)) {
            return null;
        }
        int width = visible.width();
        int height = visible.height();
        if (width <= 0 || height <= 0) {
            return null;
        }
        int targetWidth = width;
        int targetHeight = (width * 9) / 16;
        if (targetHeight > height) {
            targetHeight = height;
            targetWidth = (height * 16) / 9;
        }
        int left = visible.left + (width - targetWidth) / 2;
        int top = visible.top + (height - targetHeight) / 2;
        return new Rect(left, top, left + targetWidth, top + targetHeight);
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    private void applyPipParamsApi31(PictureInPictureParams.Builder builder) {
        builder.setAutoEnterEnabled(
            AndroidPipPolicy.shouldEnableAutoPip(
                pipPlaying,
                audioOnlyActive,
                suppressNextUserLeavePip,
                onWatchRoute
            )
        );
        builder.setSeamlessResizeEnabled(AndroidPipPolicy.shouldUseSeamlessResize());
    }

    @RequiresApi(api = Build.VERSION_CODES.O)
    private PictureInPictureParams buildPipParams() {
        List<RemoteAction> actions = new ArrayList<>(3);

        // 1. Dynamic Play / Pause RemoteAction
        int playPauseIconRes = pipPlaying ? R.drawable.ic_pip_pause : R.drawable.ic_pip_play;
        String playPauseLabel = pipPlaying ? "Pause" : "Play";
        actions.add(
            createPipRemoteAction(
                playPauseIconRes,
                playPauseLabel,
                PIP_CONTROL_TOGGLE_PLAY
            )
        );

        // 2. +10s Forward RemoteAction
        actions.add(
            createPipRemoteAction(
                R.drawable.ic_pip_forward_10,
                "+10s Forward",
                PIP_CONTROL_FORWARD_10
            )
        );

        // 3. Skip Intro RemoteAction
        actions.add(
            createPipRemoteAction(
                R.drawable.ic_pip_skip_intro,
                pipHasSkipIntro ? "Skip Intro" : "+85s Skip OP",
                PIP_CONTROL_SKIP_INTRO
            )
        );

        PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder()
            .setAspectRatio(new Rational(16, 9))
            .setActions(actions);
        Rect sourceRectHint = computePipSourceRectHint();
        if (sourceRectHint != null) {
            builder.setSourceRectHint(sourceRectHint);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            applyPipParamsApi31(builder);
        }
        return builder.build();
    }

    @RequiresApi(api = Build.VERSION_CODES.O)
    private RemoteAction createPipRemoteAction(int iconRes, String title, int controlType) {
        Intent intent = new Intent(ACTION_PIP_CONTROL);
        intent.setPackage(getPackageName());
        intent.putExtra(EXTRA_PIP_CONTROL_TYPE, controlType);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getBroadcast(
            this,
            controlType,
            intent,
            flags
        );
        Icon icon = Icon.createWithResource(this, iconRes);
        return new RemoteAction(icon, title, title, pendingIntent);
    }

    private void updateLivePipParamsIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        if (isFinishing() || isDestroyed()) return;
        if (!getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return;
        try {
            if (isInPictureInPictureMode() || Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                setPictureInPictureParams(buildPipParams());
            }
        } catch (Exception ignored) {
            /* Device may restrict live PiP param updates */
        }
    }

    private static String extractOrigin(String url) {
        try {
            Uri uri = Uri.parse(url);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme != null && host != null && !host.isEmpty()) {
                int port = uri.getPort();
                return port > 0
                    ? (scheme + "://" + host + ":" + port)
                    : (scheme + "://" + host);
            }
        } catch (Exception ignored) {
            /* Fall through to default Capacitor origin */
        }
        return "https://localhost";
    }

    private void hardenWebView() {
        if (bridge == null || bridge.getWebView() == null) return;
        final WebView webView = bridge.getWebView();
        final String serverUrl = bridge.getServerUrl();
        final String normalizedAppHost = AdBlocker.extractNormalizedHost(serverUrl);
        final String appOrigin = extractOrigin(serverUrl);

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            Set<String> allowedOrigins = Collections.singleton(appOrigin);
            WebViewCompat.addWebMessageListener(
                webView,
                "ZenkaiNativeBridge",
                allowedOrigins,
                (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                    if (!isMainFrame) return;
                    if (sourceOrigin == null || !appOrigin.equalsIgnoreCase(sourceOrigin.toString())) {
                        return;
                    }
                    handleNativeBridgeMessage(message.getData(), replyProxy);
                }
            );
        }

        // Keep WebView strictly opaque (#000000) and hardware-accelerated without an extra FBO layer.
        webView.setBackgroundColor(Color.BLACK);
        webView.setLayerType(View.LAYER_TYPE_NONE, null);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true);
            } catch (Throwable ignored) {
                /* Guard against OEM WebView renderer policy quirks */
            }
        }

        WebSettings settings = webView.getSettings();
        // Kill popup tabs & script-driven window.open() redirects at the WebView engine level.
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setLayoutAlgorithm(WebSettings.LayoutAlgorithm.NORMAL);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setGeolocationEnabled(false);

        // Gate offscreen pre-raster on >= 3.5 GiB physical RAM (non-Go 2-3 GB phones stay off).
        try {
            settings.setOffscreenPreRaster(getTotalMemoryBytes() >= MIN_MEM_OFFSCREEN_PRERASTER_BYTES);
        } catch (Throwable ignored) {
            /* Guard against OEM WebView pre-raster quirks */
        }

        // Disable OEM Force Dark / algorithmic darkening to preserve liquid-glass rendering
        // and avoid an extra GPU shader pass.
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
                WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, false);
            }
            if (WebViewFeature.isFeatureSupported(WebViewFeature.FORCE_DARK)) {
                //noinspection deprecation
                WebSettingsCompat.setForceDark(settings, WebSettingsCompat.FORCE_DARK_OFF);
            }
        } catch (Throwable ignored) {
            /* Guard against WebViewFeature / OEM darkening mismatches */
        }

        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (url == null || !url.startsWith("https://")) return;
            Uri downloadUri = Uri.parse(url);
            if (
                Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                    != PackageManager.PERMISSION_GRANTED
            ) {
                fallbackWebViewDownload(
                    downloadUri,
                    "Storage permission is required to download files in Zenkai."
                );
                return;
            }
            try {
                DownloadManager.Request req = new DownloadManager.Request(downloadUri);
                req.setMimeType(mimeType);
                req.addRequestHeader("User-Agent", userAgent);
                String filename = URLUtil.guessFileName(url, contentDisposition, mimeType);
                req.setTitle(filename);
                req.setDescription("Downloading via Zenkai");
                req.setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                );
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);
                DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                if (dm != null) {
                    dm.enqueue(req);
                    Toast.makeText(this, "Downloading " + filename, Toast.LENGTH_SHORT).show();
                } else {
                    fallbackWebViewDownload(
                        downloadUri,
                        "Android DownloadManager is unavailable."
                    );
                }
            } catch (SecurityException e) {
                fallbackWebViewDownload(
                    downloadUri,
                    "Storage permission is required to download files in Zenkai."
                );
            } catch (Exception e) {
                fallbackWebViewDownload(
                    downloadUri,
                    "Could not start download in Zenkai."
                );
            }
        });

        webView.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public void onPageCommitVisible(WebView view, String url) {
                super.onPageCommitVisible(view, url);
                markFirstPaintReady();
                lastInjectedInsetJs = null;
                applyCachedInsetsToWebView(true);
                injectNativeHardwareTelemetry(view);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                markFirstPaintReady();
                applyCachedInsetsToWebView(false);
                injectNativeHardwareTelemetry(view);
                rememberAppUrl(url, serverUrl);
                if (isTelevision() && view != null) {
                    view.evaluateJavascript(
                        "window.__ZENKAI_IS_TV__=true;if(document.documentElement){document.documentElement.setAttribute('data-tv','true');}",
                        null
                    );
                }
                if (inPipMode) {
                    dispatchPipModeToWebView(true);
                }
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                super.doUpdateVisitedHistory(view, url, isReload);
                rememberAppUrl(url, serverUrl);
            }

            @Override
            @RequiresApi(api = Build.VERSION_CODES.O)
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                return handleRenderProcessGone(view, detail, serverUrl);
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (request != null && AdBlocker.shouldBlockForHost(request.getUrl(), normalizedAppHost)) {
                    return AdBlocker.emptyBlockedResponse();
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request == null || request.getUrl() == null) return true;
                Uri uri = request.getUrl();
                if (AdBlocker.isAppOriginForHost(uri, normalizedAppHost)) {
                    return super.shouldOverrideUrlLoading(view, request);
                }
                // Block all ad redirects, intent:// hijacks, and unknown external top-level navigations.
                if (AdBlocker.shouldBlockForHost(uri, normalizedAppHost)) {
                    return true;
                }
                if (request.isForMainFrame()) {
                    if (AdBlocker.isSafeExternalLink(uri)) {
                        try {
                            Intent external = new Intent(Intent.ACTION_VIEW, uri);
                            external.addCategory(Intent.CATEGORY_BROWSABLE);
                            startActivity(external);
                        } catch (Exception ignored) {
                            /* ignore missing browser handler */
                        }
                    }
                    // Never allow a third-party domain to replace the Zenkai WebView top frame.
                    return true;
                }
                return super.shouldOverrideUrlLoading(view, request);
            }
        });

        webView.setWebChromeClient(new BridgeWebChromeClient(bridge) {
            @Override
            public boolean onCreateWindow(
                WebView view,
                boolean isDialog,
                boolean isUserGesture,
                Message resultMsg
            ) {
                // Hard block all popup / popunder windows triggered by fallback embeds.
                return false;
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customFullscreenView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customFullscreenView = view;
                customViewCallback = callback;
                savedOrientation = getRequestedOrientation();

                FrameLayout decor = (FrameLayout) getWindow().getDecorView();
                view.setBackgroundColor(Color.BLACK);
                decor.addView(
                    view,
                    new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                );
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                setSystemBarsHidden(true);
                // Yield preferredDisplayModeId during fullscreen video so the OS can match
                // 24fps/60Hz video cadence cleanly instead of locking 120Hz.
                resetPreferredRefreshRate();
                startPlaybackThermalPolling();
            }

            @Override
            public void onHideCustomView() {
                exitCustomFullscreen();
            }
        });
    }

    private void rememberAppUrl(String url, String serverUrl) {
        if (url == null || url.isEmpty()) return;
        try {
            Uri uri = Uri.parse(url);
            if (AdBlocker.isAppOrigin(uri, serverUrl)) {
                lastAppUrl = url;
                boolean watchRoute = AndroidPipPolicy.isWatchRouteUrl(url);
                boolean routeChanged = onWatchRoute != watchRoute;
                onWatchRoute = watchRoute;
                if (!watchRoute) {
                    boolean hadActivePlayback = pipPlaying || pipHasSkipIntro || inlineVideoPlaying;
                    pipPlaying = false;
                    pipHasSkipIntro = false;
                    inlineVideoPlaying = false;
                    if (hadActivePlayback || routeChanged) {
                        runOnUiThread(() -> {
                            stopPlaybackThermalPolling();
                            applyPreferredHighRefreshRate();
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                updateLivePipParamsIfNeeded();
                            }
                        });
                    }
                } else if (routeChanged && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    runOnUiThread(this::updateLivePipParamsIfNeeded);
                }
            }
        } catch (Exception ignored) {
            /* Ignore malformed URLs */
        }
    }

    private void restorePendingRecoveryUrlIfNeeded() {
        if (bridge == null || bridge.getWebView() == null) return;
        SharedPreferences prefs = getSharedPreferences(PREFS_RECOVERY, MODE_PRIVATE);
        final String pendingUrl = prefs.getString(KEY_RECOVERY_URL, null);
        final long pendingTsSec = prefs.getLong(KEY_RECOVERY_TIMESTAMP_SEC, 0L);
        if (pendingUrl == null || pendingUrl.isEmpty()) return;
        prefs.edit()
            .remove(KEY_RECOVERY_URL)
            .remove(KEY_RECOVERY_TIMESTAMP_SEC)
            .apply();

        final String serverUrl = bridge.getServerUrl();
        try {
            Uri uri = Uri.parse(pendingUrl);
            if (!AdBlocker.isAppOrigin(uri, serverUrl)) return;
        } catch (Exception ignored) {
            return;
        }
        lastAppUrl = pendingUrl;
        lastPlaybackTimestampSec = Math.max(0L, pendingTsSec);
        pendingRecoveryTimestampSec = Math.max(0L, pendingTsSec);
        final WebView webView = bridge.getWebView();
        webView.post(() -> {
            if (!isFinishing() && !isDestroyed()) {
                webView.loadUrl(pendingUrl);
            }
        });
    }

    @RequiresApi(api = Build.VERSION_CODES.O)
    private boolean handleRenderProcessGone(
        WebView view,
        RenderProcessGoneDetail detail,
        String serverUrl
    ) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        if (renderRecoveryInProgress) return true;
        renderRecoveryInProgress = true;

        final long nowMs = System.currentTimeMillis();
        final SharedPreferences prefs = getSharedPreferences(PREFS_RECOVERY, MODE_PRIVATE);
        final long windowStart = prefs.getLong(KEY_RECOVERY_WINDOW_MS, 0L);
        int recentCount = prefs.getInt(KEY_RECOVERY_COUNT, 0);
        if (nowMs - windowStart > RENDER_RECOVERY_WINDOW_MS) {
            recentCount = 0;
        }
        recentCount += 1;

        // Crash-loop guard: if the same route crashes repeatedly within 60s,
        // recover back to the clean app home origin instead of looping forever.
        final String urlToRestore =
            recentCount <= MAX_RENDER_RECOVERIES_PER_WINDOW ? lastAppUrl : serverUrl;
        final SharedPreferences.Editor editor = prefs.edit()
            .putLong(KEY_RECOVERY_WINDOW_MS, recentCount == 1 ? nowMs : windowStart)
            .putInt(KEY_RECOVERY_COUNT, recentCount);

        if (urlToRestore != null && !urlToRestore.isEmpty()) {
            try {
                if (AdBlocker.isAppOrigin(Uri.parse(urlToRestore), serverUrl)) {
                    editor.putString(KEY_RECOVERY_URL, urlToRestore);
                    if (lastPlaybackTimestampSec > 0L && recentCount <= MAX_RENDER_RECOVERIES_PER_WINDOW) {
                        editor.putLong(KEY_RECOVERY_TIMESTAMP_SEC, lastPlaybackTimestampSec);
                    } else {
                        editor.remove(KEY_RECOVERY_TIMESTAMP_SEC);
                    }
                }
            } catch (Exception ignored) {
                /* Ignore invalid stored URL */
            }
        }
        editor.apply();

        if (customFullscreenView != null) {
            exitCustomFullscreen();
        }

        // Aegis-WebView teardown: detach clients, stop loading, remove from view tree,
        // and destroy the crashed WebView cleanly so Activity recreation never throws.
        if (view != null) {
            try {
                view.stopLoading();
            } catch (Exception ignored) {
                /* Renderer already gone */
            }
            try {
                view.setWebViewClient(new WebViewClient());
                view.setWebChromeClient(null);
            } catch (Exception ignored) {
                /* Ignore client detach errors */
            }
            try {
                ViewGroup parent = (ViewGroup) view.getParent();
                if (parent != null) {
                    parent.removeView(view);
                }
            } catch (Exception ignored) {
                /* View may already be detached */
            }
            try {
                view.destroy();
            } catch (Exception ignored) {
                /* Ignore already-destroyed WebView */
            }
        }

        final boolean didCrash = detail != null && detail.didCrash();
        final String notice = didCrash
            ? "Restoring player after renderer crash…"
            : "Restoring session…";
        runOnUiThread(() -> {
            Toast.makeText(this, notice, Toast.LENGTH_SHORT).show();
            if (!isFinishing() && !isDestroyed()) {
                recreate();
            }
        });
        return true;
    }

    private void fallbackWebViewDownload(Uri uri, String failureToast) {
        if (uri != null && "https".equalsIgnoreCase(uri.getScheme())) {
            try {
                Intent external = new Intent(Intent.ACTION_VIEW, uri);
                external.addCategory(Intent.CATEGORY_BROWSABLE);
                startActivity(external);
                Toast.makeText(this, "Opening download in browser...", Toast.LENGTH_SHORT).show();
                return;
            } catch (Exception ignored) {
                /* Fall through to visible toast when no browser can handle the link */
            }
        }
        Toast.makeText(this, failureToast, Toast.LENGTH_LONG).show();
    }

    void suppressNextUserLeavePip() {
        suppressNextUserLeavePip = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runOnUiThread(this::updateLivePipParamsIfNeeded);
        }
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        boolean suppressed = suppressNextUserLeavePip;
        if (suppressed) {
            suppressNextUserLeavePip = false;
            return;
        }
        boolean hasPipFeature = getPackageManager().hasSystemFeature(
            PackageManager.FEATURE_PICTURE_IN_PICTURE
        );
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            AndroidPipPolicy.shouldEnterPipOnUserLeave(
                Build.VERSION.SDK_INT,
                isInPictureInPictureMode(),
                hasPipFeature,
                pipPlaying,
                audioOnlyActive,
                false,
                onWatchRoute
            )
        ) {
            dispatchPipModeToWebView(true);
            try {
                boolean entered = enterPictureInPictureMode(buildPipParams());
                if (!entered) {
                    dispatchPipModeToWebView(false);
                }
            } catch (Exception ignored) {
                dispatchPipModeToWebView(false);
                /* Device may not allow PiP */
            }
        }
    }

    private void exitCustomFullscreen() {
        if (customFullscreenView == null) return;
        FrameLayout decor = (FrameLayout) getWindow().getDecorView();
        decor.removeView(customFullscreenView);
        customFullscreenView = null;
        if (customViewCallback != null) {
            customViewCallback.onCustomViewHidden();
            customViewCallback = null;
        }
        setSystemBarsHidden(false);
        setRequestedOrientation(savedOrientation);
        if (!inlineVideoPlaying) {
            stopPlaybackThermalPolling();
        }
        applyPreferredHighRefreshRate();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            updateLivePipParamsIfNeeded();
        }
    }

    private void setSystemBarsHidden(boolean hidden) {
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller == null) return;
        if (hidden) {
            controller.setSystemBarsBehavior(
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            );
            controller.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars());
        }
    }

    private boolean isTelevision() {
        try {
            UiModeManager uiModeManager = (UiModeManager) getSystemService(UI_MODE_SERVICE);
            if (
                uiModeManager != null &&
                uiModeManager.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION
            ) {
                return true;
            }
            return getPackageManager().hasSystemFeature(PackageManager.FEATURE_LEANBACK);
        } catch (Exception ignored) {
            return false;
        }
    }
}
