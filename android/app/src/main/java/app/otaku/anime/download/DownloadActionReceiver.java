package app.otaku.anime.download;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Handles interactive Pause, Resume, and Cancel actions tapped directly from
 * the persistent Android download notification.
 */
public class DownloadActionReceiver extends BroadcastReceiver {

    public static final String ACTION_PAUSE = "app.otaku.anime.download.ACTION_PAUSE";
    public static final String ACTION_RESUME = "app.otaku.anime.download.ACTION_RESUME";
    public static final String ACTION_CANCEL = "app.otaku.anime.download.ACTION_CANCEL";
    public static final String EXTRA_JOB_ID = "jobId";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        String jobId = intent.getStringExtra(EXTRA_JOB_ID);
        if (action == null || jobId == null || jobId.isEmpty()) return;

        NativeDownloadEngine engine = NativeDownloadEngine.getInstance(context.getApplicationContext());
        if (ACTION_PAUSE.equals(action)) {
            engine.pauseDownload(jobId, "Paused by user");
        } else if (ACTION_RESUME.equals(action)) {
            engine.resumeDownload(jobId);
        } else if (ACTION_CANCEL.equals(action)) {
            engine.cancelDownload(jobId);
        }
    }
}
