package app.otaku.anime.download;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.work.ForegroundInfo;

import java.util.List;
import java.util.Locale;

import app.otaku.anime.MainActivity;
import app.otaku.anime.R;

/**
 * ForegroundService (`dataSync`) that keeps native episode downloads alive
 * across app backgrounding, screen lock, Doze mode, and WebView closure while
 * displaying live speed, progress, and interactive Pause/Resume/Cancel actions.
 */
public class ZenkaiDownloadService extends Service {

    public static final String CHANNEL_PROGRESS_ID = "zenkai_downloads_progress";
    public static final String CHANNEL_COMPLETE_ID = "zenkai_downloads_complete";
    public static final int FOREGROUND_NOTIFICATION_ID = 41001;
    public static final int WORKER_NOTIFICATION_ID = 41002;
    public static final int COMPLETE_NOTIFICATION_BASE_ID = 42000;

    public static final String ACTION_START_OR_UPDATE = "app.otaku.anime.download.ACTION_START_OR_UPDATE";
    public static final String ACTION_STOP_IF_IDLE = "app.otaku.anime.download.ACTION_STOP_IF_IDLE";

    private static final long WAKELOCK_TIMEOUT_MS = 15L * 60L * 1000L; // 15 min bounded timeout

    interface TimeoutCallbacks {
        List<String> pauseRunningJobs(String reason);
        void enqueueWorker(String jobId);
        void releaseWakeLock();
        void stopForegroundIfStarted();
        @Nullable
        DownloadCheckpointStore.JobRecord getPrimaryPausedJob();
        void postPausedNotification(DownloadCheckpointStore.JobRecord job);
        void cancelProgressNotification();
        void stopSelfService();
    }

    private PowerManager.WakeLock wakeLock;
    private boolean foregroundStarted = false;

    public static void ensureRunning(Context context) {
        if (context == null) return;
        Intent intent = new Intent(context, ZenkaiDownloadService.class);
        intent.setAction(ACTION_START_OR_UPDATE);
        try {
            ContextCompat.startForegroundService(context, intent);
        } catch (Exception ignored) {
            /* Fallback if OS restricts background FGS start */
        }
    }

    public static void notifyStopIfIdle(Context context) {
        if (context == null) return;
        NativeDownloadEngine engine = NativeDownloadEngine.getInstance(context.getApplicationContext());
        if (engine.getPrimaryRunningJob() != null) {
            return;
        }
        Intent intent = new Intent(context, ZenkaiDownloadService.class);
        try {
            context.stopService(intent);
        } catch (Exception ignored) {
            /* Service not running */
        }
        DownloadCheckpointStore.JobRecord paused = engine.getPrimaryPausedJob();
        if (paused != null) {
            postPausedNotification(context.getApplicationContext(), paused);
        } else {
            cancelProgressNotification(context.getApplicationContext());
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        try {
            ensureChannels();
        } catch (Throwable ignored) {
            /* Guard notification channel creation against OEM quirks */
        }
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ZankaiV2:DownloadWakeLock");
                wakeLock.setReferenceCounted(false);
            }
        } catch (Throwable ignored) {
            /* Guard WakeLock allocation against OEM restrictions */
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START_OR_UPDATE;
        NativeDownloadEngine engine = NativeDownloadEngine.getInstance(getApplicationContext());
        DownloadCheckpointStore.JobRecord running = engine.getPrimaryRunningJob();

        if (!ACTION_STOP_IF_IDLE.equals(action) && running == null) {
            DownloadCheckpointStore.JobRecord paused = engine.getPrimaryPausedJob();
            if (paused != null && "Resuming…".equals(paused.pauseReason)) {
                engine.resumeDownload(paused.jobId);
                running = engine.getPrimaryRunningJob();
            }
        }

        if (ACTION_STOP_IF_IDLE.equals(action) || running == null) {
            releaseWakeLock();
            if (!foregroundStarted && ACTION_START_OR_UPDATE.equals(action)) {
                startForegroundCompat(FOREGROUND_NOTIFICATION_ID, buildMinimalNotification(this));
                foregroundStarted = true;
            }
            if (foregroundStarted) {
                stopForegroundCompat(true);
                foregroundStarted = false;
            }
            DownloadCheckpointStore.JobRecord paused = engine.getPrimaryPausedJob();
            if (paused != null) {
                postPausedNotification(getApplicationContext(), paused);
            } else {
                cancelProgressNotification(getApplicationContext());
            }
            stopSelf();
            return START_NOT_STICKY;
        }

        acquireWakeLock();
        Notification notification = buildProgressNotification(this, running);
        if (!foregroundStarted) {
            startForegroundCompat(FOREGROUND_NOTIFICATION_ID, notification);
            foregroundStarted = true;
        } else {
            postNotificationIfPermitted(this, FOREGROUND_NOTIFICATION_ID, notification);
        }

        return START_NOT_STICKY;
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        NativeDownloadEngine engine = NativeDownloadEngine.getInstance(getApplicationContext());
        executeTimeoutShutdown(new TimeoutCallbacks() {
            @Override
            public List<String> pauseRunningJobs(String reason) {
                return engine.pauseAllRunningJobs(reason);
            }

            @Override
            public void enqueueWorker(String jobId) {
                ZenkaiDownloadWorker.enqueue(getApplicationContext(), jobId);
            }

            @Override
            public void releaseWakeLock() {
                ZenkaiDownloadService.this.releaseWakeLock();
            }

            @Override
            public void stopForegroundIfStarted() {
                if (foregroundStarted) {
                    stopForegroundCompat(true);
                    foregroundStarted = false;
                }
            }

            @Nullable
            @Override
            public DownloadCheckpointStore.JobRecord getPrimaryPausedJob() {
                return engine.getPrimaryPausedJob();
            }

            @Override
            public void postPausedNotification(DownloadCheckpointStore.JobRecord job) {
                ZenkaiDownloadService.postPausedNotification(getApplicationContext(), job);
            }

            @Override
            public void cancelProgressNotification() {
                ZenkaiDownloadService.cancelProgressNotification(getApplicationContext());
            }

            @Override
            public void stopSelfService() {
                stopSelf();
            }
        });
    }

    static void executeTimeoutShutdown(@NonNull TimeoutCallbacks callbacks) {
        List<String> pausedJobIds = callbacks.pauseRunningJobs("Resuming…");
        if (pausedJobIds != null) {
            for (String jobId : pausedJobIds) {
                if (jobId != null && !jobId.isEmpty()) {
                    callbacks.enqueueWorker(jobId);
                }
            }
        }
        callbacks.releaseWakeLock();
        callbacks.stopForegroundIfStarted();
        DownloadCheckpointStore.JobRecord paused = callbacks.getPrimaryPausedJob();
        if (paused != null) {
            callbacks.postPausedNotification(paused);
        } else {
            callbacks.cancelProgressNotification();
        }
        callbacks.stopSelfService();
    }

    @Override
    public void onDestroy() {
        releaseWakeLock();
        foregroundStarted = false;
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    public static void postPausedNotification(Context context, DownloadCheckpointStore.JobRecord job) {
        if (context == null || job == null) return;
        ensureChannelsForContext(context);
        Notification notification = buildProgressNotification(context, job);
        postNotificationIfPermitted(context, FOREGROUND_NOTIFICATION_ID, notification);
    }

    public static void cancelProgressNotification(Context context) {
        if (context == null) return;
        try {
            NotificationManagerCompat.from(context).cancel(FOREGROUND_NOTIFICATION_ID);
        } catch (Exception ignored) {
            /* ignore */
        }
    }

    @NonNull
    public static ForegroundInfo createDataSyncForegroundInfo(
        int notificationId,
        @NonNull Notification notification
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return new ForegroundInfo(
                notificationId,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            );
        }
        return new ForegroundInfo(notificationId, notification);
    }

    public static void postCompletionNotification(
        Context context,
        DownloadCheckpointStore.JobRecord job,
        boolean success,
        String detail
    ) {
        if (context == null || job == null) return;
        ensureChannelsForContext(context);
        if (!canPostNotifications(context)) return;

        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
            context,
            100,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        String titleText = success
            ? "Downloaded " + job.title + " · Ep " + job.ep
            : "Download failed · " + job.title + " Ep " + job.ep;
        String bodyText = detail != null && !detail.isEmpty()
            ? detail
            : (success ? "Saved to Downloads" : "Tap to open Zenkai and retry.");

        Notification notif = new NotificationCompat.Builder(context, CHANNEL_COMPLETE_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(titleText)
            .setContentText(bodyText)
            .setContentIntent(contentIntent)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .build();

        int notifId = COMPLETE_NOTIFICATION_BASE_ID + Math.abs(job.jobId.hashCode() % 1000);
        try {
            NotificationManagerCompat.from(context).notify(notifId, notif);
        } catch (SecurityException ignored) {
            /* Notification permission revoked */
        }
    }

    public static Notification buildWorkerNotification(Context context, String title, String statusText) {
        ensureChannelsForContext(context);
        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
            context,
            102,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        return new NotificationCompat.Builder(context, CHANNEL_PROGRESS_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title != null && !title.isEmpty() ? title : "Zenkai Downloads")
            .setContentText(statusText != null && !statusText.isEmpty() ? statusText : "Downloading episodes…")
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setProgress(100, 0, true)
            .build();
    }

    private static Notification buildMinimalNotification(Context context) {
        ensureChannelsForContext(context);
        return new NotificationCompat.Builder(context, CHANNEL_PROGRESS_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Zenkai Downloads")
            .setContentText("Syncing download status…")
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .build();
    }

    public static Notification buildProgressNotification(Context context, DownloadCheckpointStore.JobRecord job) {
        ensureChannelsForContext(context);
        boolean paused = "paused".equals(job.stage);
        boolean saving = "saving".equals(job.stage);

        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
            context,
            101,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        String title = (job.title != null && !job.title.isEmpty() ? job.title : "Zenkai Episode")
            + " · Ep " + job.ep;

        String statusText;
        if (paused) {
            statusText = job.pauseReason != null && !job.pauseReason.isEmpty()
                ? job.pauseReason
                : "Paused · " + job.percent + "%";
        } else if (saving) {
            statusText = "Finalizing MP4…";
        } else if ("resolving".equals(job.stage) || "preparing".equals(job.stage)) {
            statusText = "Connecting to stream…";
        } else {
            StringBuilder sb = new StringBuilder();
            sb.append(job.percent).append("%");
            if (job.bytesDownloaded > 0) {
                sb.append(" · ").append(formatBytes(job.bytesDownloaded));
            }
            if (job.speedBytesPerSec > 0) {
                sb.append(" · ").append(formatBytes((long) job.speedBytesPerSec)).append("/s");
            }
            statusText = sb.toString();
        }

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_PROGRESS_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(statusText)
            .setContentIntent(contentIntent)
            .setOngoing(!paused)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS);

        if ("resolving".equals(job.stage) || "preparing".equals(job.stage) || saving) {
            builder.setProgress(100, Math.max(0, Math.min(100, job.percent)), true);
        } else {
            builder.setProgress(100, Math.max(0, Math.min(100, job.percent)), false);
        }

        // Interactive Pause / Resume action
        Intent toggleIntent = new Intent(context, DownloadActionReceiver.class);
        toggleIntent.setAction(paused ? DownloadActionReceiver.ACTION_RESUME : DownloadActionReceiver.ACTION_PAUSE);
        toggleIntent.putExtra(DownloadActionReceiver.EXTRA_JOB_ID, job.jobId);
        PendingIntent togglePi = PendingIntent.getBroadcast(
            context,
            paused ? 201 : 202,
            toggleIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        builder.addAction(0, paused ? "Resume" : "Pause", togglePi);

        // Interactive Cancel action
        Intent cancelIntent = new Intent(context, DownloadActionReceiver.class);
        cancelIntent.setAction(DownloadActionReceiver.ACTION_CANCEL);
        cancelIntent.putExtra(DownloadActionReceiver.EXTRA_JOB_ID, job.jobId);
        PendingIntent cancelPi = PendingIntent.getBroadcast(
            context,
            203,
            cancelIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        builder.addAction(0, "Cancel", cancelPi);

        return builder.build();
    }

    private void startForegroundCompat(int id, Notification notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(id, notification);
            }
        } catch (Throwable ignored) {
            /* Guard against ForegroundServiceStartNotAllowedException / SecurityException on Android 14+ OEMs */
        }
    }

    private void stopForegroundCompat(boolean removeNotification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(removeNotification ? STOP_FOREGROUND_REMOVE : STOP_FOREGROUND_DETACH);
            } else {
                //noinspection deprecation
                stopForeground(removeNotification);
            }
        } catch (Throwable ignored) {
            /* Ignore stopForeground errors */
        }
    }

    private static void postNotificationIfPermitted(Context context, int id, Notification notification) {
        if (!canPostNotifications(context)) return;
        try {
            NotificationManagerCompat.from(context).notify(id, notification);
        } catch (SecurityException ignored) {
            /* ignore */
        }
    }

    private static boolean canPostNotifications(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
        }
        return true;
    }

    private void ensureChannels() {
        ensureChannelsForContext(this);
    }

    private static void ensureChannelsForContext(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        if (nm.getNotificationChannel(CHANNEL_PROGRESS_ID) == null) {
            NotificationChannel progress = new NotificationChannel(
                CHANNEL_PROGRESS_ID,
                "Episode Downloads",
                NotificationManager.IMPORTANCE_LOW
            );
            progress.setDescription("Live progress for background episode downloads");
            progress.setShowBadge(false);
            nm.createNotificationChannel(progress);
        }
        if (nm.getNotificationChannel(CHANNEL_COMPLETE_ID) == null) {
            NotificationChannel complete = new NotificationChannel(
                CHANNEL_COMPLETE_ID,
                "Completed Downloads",
                NotificationManager.IMPORTANCE_DEFAULT
            );
            complete.setDescription("Alerts when episode downloads finish or fail");
            nm.createNotificationChannel(complete);
        }
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire(WAKELOCK_TIMEOUT_MS);
            }
        } catch (Exception ignored) {
            /* ignore */
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {
            /* ignore */
        }
    }

    private static String formatBytes(long bytes) {
        if (bytes < 1024) return bytes + " B";
        double kb = bytes / 1024.0;
        if (kb < 1024.0) return String.format(Locale.US, "%.0f KB", kb);
        double mb = kb / 1024.0;
        if (mb < 1024.0) return String.format(Locale.US, "%.1f MB", mb);
        return String.format(Locale.US, "%.2f GB", mb / 1024.0);
    }
}
