package app.otaku.anime;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.widget.RemoteViews;

import java.util.List;

/**
 * Android Home Screen Widget displaying Continue Watching and Airing Today
 * mirrored from the web layer via {@link ZenkaiWidgetStore}, with deep-link
 * taps directly into {@link MainActivity}.
 */
public class ZenkaiHomeWidgetProvider extends AppWidgetProvider {

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        if (context == null || appWidgetManager == null || appWidgetIds == null) return;
        for (int widgetId : appWidgetIds) {
            try {
                updateWidget(context, appWidgetManager, widgetId);
            } catch (Throwable ignored) {
                /* Guard widget rendering against OEM launcher quirks */
            }
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(
        Context context,
        AppWidgetManager appWidgetManager,
        int appWidgetId,
        Bundle newOptions
    ) {
        super.onAppWidgetOptionsChanged(context, appWidgetManager, appWidgetId, newOptions);
        if (context == null || appWidgetManager == null) return;
        try {
            updateWidget(context, appWidgetManager, appWidgetId);
        } catch (Throwable ignored) {
            /* Guard widget resize updates against OEM launcher quirks */
        }
    }

    public static void requestUpdate(Context context) {
        if (context == null) return;
        try {
            AppWidgetManager manager = AppWidgetManager.getInstance(context);
            ComponentName component = new ComponentName(context, ZenkaiHomeWidgetProvider.class);
            int[] ids = manager.getAppWidgetIds(component);
            if (ids != null && ids.length > 0) {
                for (int id : ids) {
                    updateWidget(context, manager, id);
                }
            }
        } catch (Throwable ignored) {
            /* AppWidgetManager unavailable on restricted devices */
        }
    }

    private static void updateWidget(Context context, AppWidgetManager manager, int widgetId) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_zenkai_home);

        List<ZenkaiWidgetStore.WidgetEntry> continueList =
            ZenkaiWidgetStore.loadContinueWatching(context);
        List<ZenkaiWidgetStore.WidgetEntry> airingList =
            ZenkaiWidgetStore.loadAiringToday(context);

        ZenkaiWidgetStore.WidgetEntry primary = continueList.isEmpty() ? null : continueList.get(0);
        ZenkaiWidgetStore.WidgetEntry secondary =
            continueList.size() > 1
                ? continueList.get(1)
                : (airingList.isEmpty() ? null : airingList.get(0));

        if (primary != null) {
            views.setTextViewText(R.id.widget_primary_title, primary.title);
            views.setTextViewText(
                R.id.widget_primary_subtitle,
                primary.subtitle.isEmpty() ? "Tap to resume watching" : primary.subtitle
            );
            views.setOnClickPendingIntent(
                R.id.widget_primary_row,
                createDeepLinkIntent(context, primary.route, 201)
            );
        } else {
            views.setTextViewText(R.id.widget_primary_title, "Continue Watching");
            views.setTextViewText(R.id.widget_primary_subtitle, "Open Zenkai to pick an anime");
            views.setOnClickPendingIntent(
                R.id.widget_primary_row,
                createDeepLinkIntent(context, "/", 201)
            );
        }

        if (secondary != null) {
            views.setTextViewText(R.id.widget_secondary_title, secondary.title);
            views.setTextViewText(
                R.id.widget_secondary_subtitle,
                secondary.subtitle.isEmpty() ? "Airing Today" : secondary.subtitle
            );
            views.setOnClickPendingIntent(
                R.id.widget_secondary_row,
                createDeepLinkIntent(context, secondary.route, 202)
            );
        } else {
            views.setTextViewText(R.id.widget_secondary_title, "Airing Today");
            views.setTextViewText(R.id.widget_secondary_subtitle, "View today's anime schedule");
            views.setOnClickPendingIntent(
                R.id.widget_secondary_row,
                createDeepLinkIntent(context, "/schedule", 202)
            );
        }

        views.setOnClickPendingIntent(
            R.id.widget_header,
            createDeepLinkIntent(context, "/", 200)
        );

        manager.updateAppWidget(widgetId, views);
    }

    private static PendingIntent createDeepLinkIntent(Context context, String route, int requestCode) {
        String safeRoute = ZenkaiWidgetStore.sanitizeRoute(route);
        Uri deepUri = Uri.parse("zenkai://open?route=" + Uri.encode(safeRoute));
        Intent intent = new Intent(Intent.ACTION_VIEW, deepUri, context, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getActivity(context, requestCode, intent, flags);
    }
}
