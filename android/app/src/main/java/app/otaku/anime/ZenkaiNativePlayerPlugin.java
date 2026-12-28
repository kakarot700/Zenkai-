package app.otaku.anime;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ConfigurationInfo;
import android.os.Build;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Capacitor plugin exposing the opt-in fullscreen native Android zero-copy
 * HyperRes-2x player ({@link ZenkaiNativePlayerActivity}) to the web player.
 */
@CapacitorPlugin(name = "ZenkaiNativePlayer")
public class ZenkaiNativePlayerPlugin extends Plugin {

    @PluginMethod
    public void isSupported(PluginCall call) {
        boolean gles3 = false;
        Context ctx = getContext();
        if (ctx != null) {
            try {
                ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
                if (am != null) {
                    ConfigurationInfo info = am.getDeviceConfigurationInfo();
                    gles3 = info != null && info.reqGlEsVersion >= 0x30000;
                }
            } catch (Exception ignored) {
                gles3 = false;
            }
        }
        JSObject ret = new JSObject();
        ret.put("supported", Build.VERSION.SDK_INT >= Build.VERSION_CODES.N);
        ret.put("apiLevel", Build.VERSION.SDK_INT);
        ret.put("gles3", gles3);
        call.resolve(ret);
    }

    @PluginMethod
    public void play(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || url.trim().isEmpty()) {
            call.reject("Missing stream URL for native Android player.");
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Android context unavailable.");
            return;
        }

        JSObject headersObj = call.getObject("headers");
        String title = call.getString("title", "");
        Double startPos = call.getDouble("startPositionSec", 0.0);
        String preset = call.getString("preset", "off");
        String weightsBaseUrl = call.getString("weightsBaseUrl", "");

        Intent intent = new Intent(ctx, ZenkaiNativePlayerActivity.class);
        intent.putExtra(ZenkaiNativePlayerActivity.EXTRA_URL, url.trim());
        if (headersObj != null) {
            intent.putExtra(ZenkaiNativePlayerActivity.EXTRA_HEADERS_JSON, headersObj.toString());
        }
        if (title != null && !title.trim().isEmpty()) {
            intent.putExtra(ZenkaiNativePlayerActivity.EXTRA_TITLE, title.trim());
        }
        intent.putExtra(
            ZenkaiNativePlayerActivity.EXTRA_START_POSITION_SEC,
            startPos != null && startPos > 0.0 ? startPos : 0.0
        );
        String resolvedPreset = preset != null && !preset.trim().isEmpty() ? preset.trim() : "off";
        intent.putExtra(
            ZenkaiNativePlayerActivity.EXTRA_PRESET,
            resolvedPreset
        );
        if (weightsBaseUrl != null && !weightsBaseUrl.trim().isEmpty()) {
            intent.putExtra(
                ZenkaiNativePlayerActivity.EXTRA_WEIGHTS_BASE_URL,
                weightsBaseUrl.trim()
            );
        }

        try {
            Activity host = getActivity();
            if (host instanceof MainActivity) {
                ((MainActivity) host).suppressNextUserLeavePip();
            }
            startActivityForResult(call, intent, "handlePlaybackResult");
        } catch (Exception err) {
            call.reject(
                err.getMessage() != null ? err.getMessage() : "Unable to launch native player."
            );
        }
    }

    @ActivityCallback
    private void handlePlaybackResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();
        Intent data = result != null ? result.getData() : null;
        if (result != null && result.getResultCode() == Activity.RESULT_OK && data != null) {
            ret.put(
                "positionSec",
                Math.max(0.0, data.getDoubleExtra(ZenkaiNativePlayerActivity.RESULT_POSITION_SEC, 0.0))
            );
            ret.put(
                "durationSec",
                Math.max(0.0, data.getDoubleExtra(ZenkaiNativePlayerActivity.RESULT_DURATION_SEC, 0.0))
            );
            ret.put(
                "completed",
                data.getBooleanExtra(ZenkaiNativePlayerActivity.RESULT_COMPLETED, false)
            );
        } else {
            ret.put("positionSec", 0.0);
            ret.put("durationSec", 0.0);
            ret.put("completed", false);
        }
        call.resolve(ret);
    }
}
