package app.otaku.anime;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Capacitor plugin exposing Android Native Polish features to the web layer:
 * 1. Continue Watching / Airing Today Home Screen Widget mirror sync
 * 2. Dynamic App Shortcuts (Resume Last Show, Search, Offline Vault)
 * 3. Open in External Player (MPV / VLC / MX) via ACTION_VIEW video/* intent
 * 4. Deep-link route handoff from widget/shortcut launches
 */
@CapacitorPlugin(name = "ZenkaiNativePolish")
public class ZenkaiNativePolishPlugin extends Plugin {

    public static void captureDeepLinkIntent(Context context, Intent intent) {
        if (context == null || intent == null) return;
        try {
            Uri data = intent.getData();
            if (data == null) return;
            String scheme = data.getScheme();
            if (("zenkai".equalsIgnoreCase(scheme) || "zenkai".equalsIgnoreCase(scheme))
                && "open".equalsIgnoreCase(data.getHost())) {
                String route = data.getQueryParameter("route");
                if (route != null && !route.isEmpty()) {
                    ZenkaiWidgetStore.setPendingDeepLink(context, route);
                }
            }
        } catch (Throwable ignored) {
            /* Guard deep-link parsing against OEM intent/URI quirks */
        }
    }

    @PluginMethod
    public void syncWidgetState(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Android context unavailable.");
            return;
        }

        List<ZenkaiWidgetStore.WidgetEntry> continueList = parseEntries(call.getArray("continueWatching"));
        List<ZenkaiWidgetStore.WidgetEntry> airingList = parseEntries(call.getArray("airingToday"));

        ZenkaiWidgetStore.saveSnapshot(ctx, continueList, airingList);
        ZenkaiHomeWidgetProvider.requestUpdate(ctx);

        String resumeTitle = continueList.isEmpty() ? "" : continueList.get(0).title;
        String resumeRoute = continueList.isEmpty() ? "/" : continueList.get(0).route;
        ZenkaiShortcutsHelper.updateDynamicShortcuts(ctx, resumeTitle, resumeRoute);

        JSObject ret = new JSObject();
        ret.put("synced", true);
        ret.put("continueCount", continueList.size());
        ret.put("airingCount", airingList.size());
        call.resolve(ret);
    }

    @PluginMethod
    public void syncShortcuts(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Android context unavailable.");
            return;
        }
        String resumeTitle = call.getString("resumeTitle", "");
        String resumeRoute = call.getString("resumeRoute", "/");
        ZenkaiShortcutsHelper.updateDynamicShortcuts(ctx, resumeTitle, resumeRoute);

        JSObject ret = new JSObject();
        ret.put("updated", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void consumePendingDeepLink(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.resolve(new JSObject());
            return;
        }
        String route = ZenkaiWidgetStore.consumePendingDeepLink(ctx);
        JSObject ret = new JSObject();
        if (route != null && !route.isEmpty()) {
            ret.put("route", route);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void openExternalPlayer(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Android context unavailable.");
            return;
        }

        String rawUrl = call.getString("url", "");
        if (rawUrl == null || (!rawUrl.startsWith("https://") && !rawUrl.startsWith("http://"))) {
            call.reject("A valid HTTP/HTTPS stream URL is required.");
            return;
        }

        String title = ZenkaiWidgetStore.sanitizeText(call.getString("title", "Zenkai Episode"), 120);
        String subtitleUrl = call.getString("subtitleUrl", "");
        String preferredPackage = call.getString("preferredPackage", "");
        long positionMs = Math.max(0L, call.getLong("positionMs", 0L));
        boolean returnResult = Boolean.TRUE.equals(call.getBoolean("returnResult", true));

        try {
            Uri videoUri = Uri.parse(rawUrl);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(videoUri, "video/*");

            // Standard extras recognized by MPV, VLC, and MX Player (Free & Pro)
            intent.putExtra("title", title);
            intent.putExtra(Intent.EXTRA_TITLE, title);
            if (positionMs > 0L) {
                int posInt = positionMs > Integer.MAX_VALUE ? Integer.MAX_VALUE : (int) positionMs;
                intent.putExtra("position", posInt);
                intent.putExtra("from_start", false);
            }
            if (returnResult) {
                intent.putExtra("return_result", true);
            }

            if (subtitleUrl != null && (subtitleUrl.startsWith("https://") || subtitleUrl.startsWith("http://"))) {
                Uri subUri = Uri.parse(subtitleUrl);
                intent.putExtra("subs", new Uri[] { subUri });
                intent.putExtra("subs.enable", new Uri[] { subUri });
                intent.putExtra("subs.name", new String[] { "Subtitles" });
                intent.putExtra("subtitles_location", subtitleUrl);
            }

            if (preferredPackage != null && !preferredPackage.trim().isEmpty()) {
                String pkg = preferredPackage.trim();
                intent.setPackage(pkg);
                try {
                    if (returnResult && getActivity() != null) {
                        startActivityForResult(call, intent, "handleExternalPlayerResult");
                        return;
                    }
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    ctx.startActivity(intent);
                    JSObject ret = new JSObject();
                    ret.put("launched", true);
                    ret.put("package", pkg);
                    call.resolve(ret);
                    return;
                } catch (Exception ignored) {
                    // Preferred player not installed — fall back to system chooser
                    intent.setPackage(null);
                }
            }

            if (returnResult && getActivity() != null) {
                Intent chooser = Intent.createChooser(intent, "Open in External Player");
                startActivityForResult(call, chooser, "handleExternalPlayerResult");
                return;
            }

            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            Intent chooser = Intent.createChooser(intent, "Open in External Player");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(chooser);

            JSObject ret = new JSObject();
            ret.put("launched", true);
            ret.put("chooser", true);
            call.resolve(ret);
        } catch (Exception err) {
            call.reject("No external video player found on this device.");
        }
    }

    @ActivityCallback
    private void handleExternalPlayerResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();
        ret.put("launched", true);
        if (result != null && result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            Intent data = result.getData();
            long returnedPos = -1L;
            if (data.hasExtra("position")) {
                int intPos = data.getIntExtra("position", -1);
                long longPos = data.getLongExtra("position", -1L);
                returnedPos = longPos > 0L ? longPos : intPos;
            } else if (data.hasExtra("extra_position")) {
                returnedPos = data.getLongExtra("extra_position", -1L);
            }
            if (returnedPos > 0L) {
                ret.put("returnedPositionMs", returnedPos);
            }
        }
        call.resolve(ret);
    }

    private static List<ZenkaiWidgetStore.WidgetEntry> parseEntries(JSArray arr) {
        List<ZenkaiWidgetStore.WidgetEntry> list = new ArrayList<>();
        if (arr == null) return list;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject obj = arr.optJSONObject(i);
            ZenkaiWidgetStore.WidgetEntry entry = ZenkaiWidgetStore.WidgetEntry.fromJson(obj);
            if (entry != null) list.add(entry);
        }
        return list;
    }
}
