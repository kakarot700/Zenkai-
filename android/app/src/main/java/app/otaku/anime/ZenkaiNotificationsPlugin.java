package app.otaku.anime;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Process;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Native Android notifications bridge for Zenkai:
 *  - `checkPermission`: Returns `"granted" | "denied" | "default"` for Android 13+
 *    `POST_NOTIFICATIONS` runtime permission and channel enablement.
 *  - `requestPermission`: Prompts the user for `POST_NOTIFICATIONS` on Android 13+.
 *  - `showNotification`: Posts a real high-importance Android notification that
 *    re-opens Zenkai when tapped.
 */
@CapacitorPlugin(
    name = "ZenkaiNotifications",
    permissions = {
        @Permission(
            strings = { Manifest.permission.POST_NOTIFICATIONS },
            alias = "notifications"
        )
    }
)
public class ZenkaiNotificationsPlugin extends Plugin {

    private static final String CHANNEL_ID = "zenkai_episodes";
    private static final String CHANNEL_NAME = "Episode Alerts";
    private static final String CHANNEL_DESC = "Notifications for new anime episodes and reminders";

    private volatile boolean channelEnsured = false;

    @Override
    public void load() {
        super.load();
        try {
            final Context ctx = getContext();
            if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O || channelEnsured) {
                return;
            }
            final Context appCtx = ctx.getApplicationContext();
            Thread initThread = new Thread(() -> {
                try {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND);
                } catch (Throwable ignored) {
                    /* ignore in non-Android JVM environments */
                }
                try {
                    ensureNotificationChannel(appCtx);
                } catch (Throwable ignored) {
                    /* Guard startup notification channel initialization */
                }
            }, "ZenkaiNotifChannelInit");
            initThread.setDaemon(true);
            initThread.start();
        } catch (Throwable ignored) {
            /* Do not crash app launch if OEM restricts thread spawn or notification setup */
        }
    }

    private void ensureNotificationChannel() {
        if (channelEnsured || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        Context ctx = getContext();
        if (ctx != null) {
            ensureNotificationChannel(ctx.getApplicationContext());
        }
    }

    private void ensureNotificationChannel(Context ctx) {
        if (channelEnsured || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        if (ctx == null) return;
        NotificationManager manager = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        if (manager.getNotificationChannel(CHANNEL_ID) != null) {
            channelEnsured = true;
            return;
        }

        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            CHANNEL_NAME,
            NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription(CHANNEL_DESC);
        channel.enableVibration(true);
        manager.createNotificationChannel(channel);
        channelEnsured = true;
    }

    private String resolvePermissionString() {
        Context ctx = getContext();
        if (ctx == null) return "denied";
        boolean enabled = NotificationManagerCompat.from(ctx).areNotificationsEnabled();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED
            ) {
                return enabled ? "granted" : "denied";
            }
            PermissionState state = getPermissionState("notifications");
            if (state == PermissionState.GRANTED) {
                return enabled ? "granted" : "denied";
            }
            if (state == PermissionState.DENIED) {
                return "denied";
            }
            return "default";
        }
        return enabled ? "granted" : "denied";
    }

    @PluginMethod
    public void checkPermission(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("permission", resolvePermissionString());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        ensureNotificationChannel();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Context ctx = getContext();
            if (
                ctx != null &&
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED
            ) {
                JSObject ret = new JSObject();
                ret.put("permission", NotificationManagerCompat.from(ctx).areNotificationsEnabled() ? "granted" : "denied");
                call.resolve(ret);
                return;
            }
            requestPermissionForAlias("notifications", call, "notificationsPermsCallback");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("permission", resolvePermissionString());
        call.resolve(ret);
    }

    @PermissionCallback
    private void notificationsPermsCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("permission", resolvePermissionString());
        call.resolve(ret);
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    public void showNotification(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Android context unavailable.");
            return;
        }
        ensureNotificationChannel();

        if (!"granted".equals(resolvePermissionString())) {
            call.reject("Notification permission not granted.");
            return;
        }

        String title = call.getString("title", "Zenkai");
        if (title == null || title.trim().isEmpty()) title = "Zenkai";
        String body = call.getString("body", "");
        if (body == null) body = "";
        String tag = call.getString("tag", null);
        int notifId = call.getInt(
            "id",
            tag != null && !tag.isEmpty()
                ? (tag.hashCode() & 0x7fffffff)
                : (int) (System.currentTimeMillis() & 0x7fffffff)
        );

        Intent launchIntent = new Intent(ctx, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(
            ctx,
            notifId,
            launchIntent,
            pendingFlags
        );

        int iconRes = ctx.getApplicationInfo().icon != 0
            ? ctx.getApplicationInfo().icon
            : android.R.drawable.ic_dialog_info;

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(iconRes)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(contentIntent);

        try {
            NotificationManagerCompat nm = NotificationManagerCompat.from(ctx);
            if (tag != null && !tag.isEmpty()) {
                nm.notify(tag, notifId, builder.build());
            } else {
                nm.notify(notifId, builder.build());
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("id", notifId);
            call.resolve(ret);
        } catch (SecurityException secErr) {
            call.reject("Notification permission denied by Android.");
        } catch (Exception err) {
            call.reject(err.getMessage() != null ? err.getMessage() : "Could not display notification.");
        }
    }
}
