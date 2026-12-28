package app.otaku.anime;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * SharedPreferences mirror storing Continue Watching and Airing Today items
 * synced from the web layer for the Zenkai Home Screen AppWidget and Dynamic Shortcuts.
 */
public final class ZenkaiWidgetStore {

    public static final String PREFS_NAME = "zenkai_widget_mirror_v1";
    public static final String KEY_CONTINUE_WATCHING = "continue_watching_json";
    public static final String KEY_AIRING_TODAY = "airing_today_json";
    public static final String KEY_UPDATED_AT = "updated_at_ms";
    public static final String KEY_PENDING_DEEP_LINK = "pending_deep_link_route";

    public static final class WidgetEntry {
        public final String title;
        public final String subtitle;
        public final String route;

        public WidgetEntry(String title, String subtitle, String route) {
            this.title = sanitizeText(title, 64);
            this.subtitle = sanitizeText(subtitle, 64);
            this.route = sanitizeRoute(route);
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("title", title);
                obj.put("subtitle", subtitle);
                obj.put("route", route);
            } catch (Exception ignored) {
                /* Never throw on basic string puts */
            }
            return obj;
        }

        public static WidgetEntry fromJson(JSONObject obj) {
            if (obj == null) return null;
            String title = obj.optString("title", "").trim();
            if (title.isEmpty()) return null;
            String subtitle = obj.optString("subtitle", "").trim();
            String route = obj.optString("route", "/").trim();
            return new WidgetEntry(title, subtitle, route);
        }
    }

    private ZenkaiWidgetStore() {}

    public static String sanitizeText(String raw, int maxLen) {
        if (raw == null) return "";
        String clean = raw.replaceAll("\\s+", " ").trim();
        return clean.length() > maxLen ? clean.substring(0, maxLen) : clean;
    }

    public static String sanitizeRoute(String raw) {
        if (raw == null) return "/";
        String trimmed = raw.trim();
        if (!trimmed.startsWith("/")) return "/";
        if (trimmed.contains("://") || trimmed.startsWith("//")) return "/";
        return trimmed.length() > 160 ? trimmed.substring(0, 160) : trimmed;
    }

    public static String serializeEntries(List<WidgetEntry> entries) {
        JSONArray arr = new JSONArray();
        if (entries != null) {
            int limit = Math.min(entries.size(), 6);
            for (int i = 0; i < limit; i++) {
                WidgetEntry item = entries.get(i);
                if (item != null && !item.title.isEmpty()) {
                    arr.put(item.toJson());
                }
            }
        }
        return arr.toString();
    }

    public static List<WidgetEntry> parseEntries(String json) {
        return deserializeEntries(json);
    }

    public static List<WidgetEntry> deserializeEntries(String json) {
        List<WidgetEntry> out = new ArrayList<>();
        if (json == null || json.trim().isEmpty()) return out;
        try {
            JSONArray arr = new JSONArray(json);
            int limit = Math.min(arr.length(), 6);
            for (int i = 0; i < limit; i++) {
                WidgetEntry item = WidgetEntry.fromJson(arr.optJSONObject(i));
                if (item != null) out.add(item);
            }
        } catch (Exception ignored) {
            /* Return empty list on malformed JSON */
        }
        return out;
    }

    public static void saveSnapshot(
        Context context,
        List<WidgetEntry> continueWatching,
        List<WidgetEntry> airingToday
    ) {
        if (context == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit()
            .putString(KEY_CONTINUE_WATCHING, serializeEntries(continueWatching))
            .putString(KEY_AIRING_TODAY, serializeEntries(airingToday))
            .putLong(KEY_UPDATED_AT, System.currentTimeMillis())
            .apply();
    }

    public static List<WidgetEntry> loadContinueWatching(Context context) {
        if (context == null) return new ArrayList<>();
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        return deserializeEntries(prefs.getString(KEY_CONTINUE_WATCHING, "[]"));
    }

    public static List<WidgetEntry> loadAiringToday(Context context) {
        if (context == null) return new ArrayList<>();
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        return deserializeEntries(prefs.getString(KEY_AIRING_TODAY, "[]"));
    }

    public static void setPendingDeepLink(Context context, String route) {
        if (context == null) return;
        String safe = sanitizeRoute(route);
        if ("/".equals(safe)) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(KEY_PENDING_DEEP_LINK, safe).apply();
    }

    public static String consumePendingDeepLink(Context context) {
        if (context == null) return null;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String route = prefs.getString(KEY_PENDING_DEEP_LINK, null);
        if (route != null && !route.isEmpty()) {
            prefs.edit().remove(KEY_PENDING_DEEP_LINK).apply();
            return sanitizeRoute(route);
        }
        return null;
    }
}
