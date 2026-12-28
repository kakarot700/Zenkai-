package app.otaku.anime;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;

import androidx.core.content.pm.ShortcutInfoCompat;
import androidx.core.content.pm.ShortcutManagerCompat;
import androidx.core.graphics.drawable.IconCompat;

import java.util.ArrayList;
import java.util.List;

/**
 * Manages Android dynamic app shortcuts (Resume Last Show, Search, Offline Vault)
 * via {@link ShortcutManagerCompat} with deep-link intent routing.
 */
public final class ZenkaiShortcutsHelper {

    public static final String SHORTCUT_RESUME = "zenkai_resume_last";
    public static final String SHORTCUT_SEARCH = "zenkai_search";
    public static final String SHORTCUT_VAULT = "zenkai_offline_vault";

    private ZenkaiShortcutsHelper() {}

    public static void updateDynamicShortcuts(
        Context context,
        String resumeTitle,
        String resumeRoute
    ) {
        if (context == null) return;
        try {
            List<ShortcutInfoCompat> shortcuts = new ArrayList<>(3);

            String safeResumeRoute = ZenkaiWidgetStore.sanitizeRoute(resumeRoute);
            String cleanTitle = ZenkaiWidgetStore.sanitizeText(resumeTitle, 28);
            String resumeLabel = cleanTitle.isEmpty() ? "Resume Watching" : "Resume: " + cleanTitle;

            shortcuts.add(
                new ShortcutInfoCompat.Builder(context, SHORTCUT_RESUME)
                    .setShortLabel(resumeLabel)
                    .setLongLabel(resumeLabel)
                    .setIcon(IconCompat.createWithResource(context, R.drawable.ic_shortcut_play))
                    .setIntent(buildDeepLinkIntent(context, safeResumeRoute))
                    .build()
            );

            shortcuts.add(
                new ShortcutInfoCompat.Builder(context, SHORTCUT_SEARCH)
                    .setShortLabel("Search Anime")
                    .setLongLabel("Search Zenkai Catalog")
                    .setIcon(IconCompat.createWithResource(context, R.drawable.ic_shortcut_search))
                    .setIntent(buildDeepLinkIntent(context, "/browse"))
                    .build()
            );

            shortcuts.add(
                new ShortcutInfoCompat.Builder(context, SHORTCUT_VAULT)
                    .setShortLabel("Offline Vault")
                    .setLongLabel("Open Offline Downloads")
                    .setIcon(IconCompat.createWithResource(context, R.drawable.ic_shortcut_vault))
                    .setIntent(buildDeepLinkIntent(context, "/my-list"))
                    .build()
            );

            ShortcutManagerCompat.setDynamicShortcuts(context, shortcuts);
        } catch (Throwable ignored) {
            /* Graceful no-op on launchers/APIs without shortcut support */
        }
    }

    private static Intent buildDeepLinkIntent(Context context, String route) {
        String safe = ZenkaiWidgetStore.sanitizeRoute(route);
        Uri uri = Uri.parse("zenkai://open?route=" + Uri.encode(safe));
        Intent intent = new Intent(Intent.ACTION_VIEW, uri, context, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return intent;
    }
}
