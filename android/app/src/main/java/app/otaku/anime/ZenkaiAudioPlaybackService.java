package app.otaku.anime;

import android.app.ForegroundServiceStartNotAllowedException;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.Nullable;
import androidx.annotation.RequiresApi;
import androidx.core.app.NotificationCompat;

/**
 * Foreground Media Playback Service (`FOREGROUND_SERVICE_MEDIA_PLAYBACK`)
 * keeping Zenkai Audio-Only playback alive cleanly when the screen turns off.
 * Strictly guarded for `minSdkVersion = 24` with API 26/29/34 guards (0 NewApi errors).
 */
public class ZenkaiAudioPlaybackService extends Service {

    public static final String ACTION_START = "app.otaku.anime.action.AUDIO_PLAYBACK_START";
    public static final String ACTION_STOP = "app.otaku.anime.action.AUDIO_PLAYBACK_STOP";
    public static final String EXTRA_TITLE = "extra_title";

    private static final String CHANNEL_ID = "zenkai_audio_playback";
    private static final int NOTIFICATION_ID = 4201;

    private MediaSession mediaSession;

    public static void startAudioService(Context context, String title) {
        if (context == null) return;
        try {
            Intent intent = new Intent(context, ZenkaiAudioPlaybackService.class);
            intent.setAction(ACTION_START);
            intent.putExtra(EXTRA_TITLE, title != null ? title : "Zenkai Audio Playback");
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundServiceApi26(context, intent);
            } else {
                context.startService(intent);
            }
        } catch (Throwable ignored) {
            /* Guard against OEM background start restrictions */
        }
    }

    public static void stopAudioService(Context context) {
        if (context == null) return;
        try {
            Intent intent = new Intent(context, ZenkaiAudioPlaybackService.class);
            intent.setAction(ACTION_STOP);
            context.stopService(intent);
        } catch (Throwable ignored) {
            /* Ignore stop errors */
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.O)
    private static void startForegroundServiceApi26(Context context, Intent intent) {
        context.startForegroundService(intent);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            if (intent != null && ACTION_STOP.equals(intent.getAction())) {
                stopForegroundCompat();
                stopSelf();
                return START_NOT_STICKY;
            }

            String title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
            if (title == null || title.trim().isEmpty()) {
                title = "Zenkai Audio-Only Playback";
            }

            ensureNotificationChannel();
            ensureMediaSession(title);
            Notification notification = buildNotification(title);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForegroundMediaApi29(notification);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Throwable t) {
            /* Guard against ForegroundServiceStartNotAllowedException / SecurityException on OEMs */
            try {
                if (isForegroundStartRestricted(t)) {
                    releaseMediaSession();
                } else {
                    releaseMediaSession();
                }
                stopSelf();
            } catch (Throwable ignored2) {
                /* Ignore stop failure */
            }
            return START_NOT_STICKY;
        }

        return START_NOT_STICKY;
    }

    private static boolean isForegroundStartRestricted(Throwable t) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return isForegroundServiceStartNotAllowedApi31(t);
        }
        return t instanceof IllegalStateException;
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    private static boolean isForegroundServiceStartNotAllowedApi31(Throwable t) {
        return t instanceof ForegroundServiceStartNotAllowedException || t instanceof IllegalStateException;
    }

    private void ensureMediaSession(String title) {
        try {
            if (mediaSession == null) {
                mediaSession = new MediaSession(this, "ZenkaiAudioPlayback");
                mediaSession.setActive(true);
            }
            mediaSession.setMetadata(
                new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, "Zenkai")
                    .build()
            );
            mediaSession.setPlaybackState(
                new PlaybackState.Builder()
                    .setState(PlaybackState.STATE_PLAYING, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 1.0f)
                    .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_STOP)
                    .build()
            );
        } catch (Throwable ignored) {
            /* MediaSession creation is best-effort on restricted OEM builds */
        }
    }

    private void releaseMediaSession() {
        MediaSession session = mediaSession;
        mediaSession = null;
        if (session != null) {
            try {
                session.setActive(false);
                session.release();
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.Q)
    private void startForegroundMediaApi29(Notification notification) {
        startForeground(
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        );
    }

    private void stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForegroundApi24();
            } else {
                stopForeground(true);
            }
        } catch (Throwable ignored) {
            /* Ignore stopForeground errors */
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.N)
    private void stopForegroundApi24() {
        stopForeground(STOP_FOREGROUND_REMOVE);
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            createChannelApi26();
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.O)
    private void createChannelApi26() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel existing = nm.getNotificationChannel(CHANNEL_ID);
        if (existing != null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "Audio-Only Playback",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Keeps anime audio playing smoothly with the screen off.");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private Notification buildNotification(String title) {
        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(this, 4201, launchIntent, piFlags);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText("Audio-Only Mode · Tap to return to Zenkai")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(contentIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .build();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        releaseMediaSession();
        stopForegroundCompat();
        super.onDestroy();
    }
}
