package app.otaku.anime.download;

import android.app.ForegroundServiceStartNotAllowedException;
import android.app.Notification;
import android.content.Context;
import android.os.Build;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.ForegroundInfo;
import androidx.work.ListenableWorker;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.WorkerParameters;

import com.google.common.util.concurrent.ListenableFuture;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * WorkManager coordination layer that ensures interrupted or queued native
 * downloads automatically resume after process death, Doze mode, or network
 * restoration when connectivity returns.
 *
 * Extends {@link ListenableWorker} so WorkManager keeps the execution slot
 * alive until {@link NativeDownloadEngine} reaches a terminal state instead of
 * returning early and letting the OS kill background download threads.
 */
public class ZenkaiDownloadWorker extends ListenableWorker {

    public static final String KEY_JOB_ID = "jobId";
    private static final String UNIQUE_PREFIX = "zenkai_dl_";

    private static final AtomicInteger THREAD_COUNTER = new AtomicInteger(1);
    private static final ExecutorService WORKER_EXECUTOR = Executors.newCachedThreadPool(runnable -> {
        Thread t = new Thread(runnable, "ZenkaiDlWorker-" + THREAD_COUNTER.getAndIncrement());
        t.setDaemon(true);
        return t;
    });

    interface EngineBridge {
        @Nullable
        DownloadCheckpointStore.JobRecord getJobRecord(String jobId);
        boolean resumeDownloadInWorker(String jobId);
        boolean pauseDownload(String jobId, String reason);
        @NonNull
        CompletableFuture<DownloadCheckpointStore.JobRecord> awaitJobCompletion(String jobId);
    }

    interface ForegroundPromoter {
        @Nullable
        ListenableFuture<Void> promote(@NonNull DownloadCheckpointStore.JobRecord record);
    }

    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private final AtomicBoolean resumedByThisWorker = new AtomicBoolean(false);
    private volatile String activeJobId;
    private volatile NativeDownloadEngine.SettableListenableFuture<Result> activeResultFuture;
    private volatile EngineBridge activeBridge;

    public ZenkaiDownloadWorker(@NonNull Context context, @NonNull WorkerParameters workerParams) {
        super(context, workerParams);
    }

    public static void enqueue(Context context, String jobId) {
        if (context == null || jobId == null || jobId.isEmpty()) return;
        try {
            Constraints constraints = new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build();
            Data input = new Data.Builder()
                .putString(KEY_JOB_ID, jobId)
                .build();
            OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(ZenkaiDownloadWorker.class)
                .setConstraints(constraints)
                .setInputData(input)
                .build();
            WorkManager.getInstance(context.getApplicationContext())
                .enqueueUniqueWork(UNIQUE_PREFIX + jobId, ExistingWorkPolicy.KEEP, request);
        } catch (Exception ignored) {
            /* WorkManager unavailable in some test environments */
        }
    }

    public static void cancel(Context context, String jobId) {
        if (context == null || jobId == null || jobId.isEmpty()) return;
        try {
            WorkManager.getInstance(context.getApplicationContext())
                .cancelUniqueWork(UNIQUE_PREFIX + jobId);
        } catch (Exception ignored) {
            /* ignore */
        }
    }

    @NonNull
    @Override
    public ListenableFuture<Result> startWork() {
        final String jobId = getInputData().getString(KEY_JOB_ID);
        final NativeDownloadEngine.SettableListenableFuture<Result> resultFuture =
            new NativeDownloadEngine.SettableListenableFuture<>();
        this.activeResultFuture = resultFuture;

        if (jobId == null || jobId.isEmpty()) {
            resultFuture.set(Result.success());
            return resultFuture;
        }

        final Context appContext = getApplicationContext();
        final NativeDownloadEngine engine = NativeDownloadEngine.getInstance(appContext);
        final EngineBridge bridge = new EngineBridge() {
            @Nullable
            @Override
            public DownloadCheckpointStore.JobRecord getJobRecord(String id) {
                return engine.getJobRecord(id);
            }

            @Override
            public boolean resumeDownloadInWorker(String id) {
                return engine.resumeDownloadInWorker(id);
            }

            @Override
            public boolean pauseDownload(String id, String reason) {
                return engine.pauseDownload(id, reason);
            }

            @NonNull
            @Override
            public CompletableFuture<DownloadCheckpointStore.JobRecord> awaitJobCompletion(String id) {
                return engine.awaitJobCompletion(id);
            }
        };
        this.activeBridge = bridge;
        this.activeJobId = jobId;

        final ForegroundPromoter promoter = record -> {
            Notification notification = ZenkaiDownloadService.buildProgressNotification(appContext, record);
            ForegroundInfo info = ZenkaiDownloadService.createDataSyncForegroundInfo(
                ZenkaiDownloadService.WORKER_NOTIFICATION_ID,
                notification
            );
            return setForegroundAsync(info);
        };

        WORKER_EXECUTOR.execute(() ->
            executeDownloadWork(jobId, bridge, promoter, stopped, resumedByThisWorker, resultFuture, WORKER_EXECUTOR)
        );
        return resultFuture;
    }

    @Override
    public void onStopped() {
        super.onStopped();
        handleWorkerStopped(activeJobId, activeBridge, stopped, resultFutureOrNull(), resumedByThisWorker.get());
    }

    private NativeDownloadEngine.SettableListenableFuture<Result> resultFutureOrNull() {
        return activeResultFuture;
    }

    static void executeDownloadWork(
        @Nullable String jobId,
        @NonNull EngineBridge bridge,
        @Nullable ForegroundPromoter promoter,
        @NonNull AtomicBoolean stoppedFlag,
        @NonNull NativeDownloadEngine.SettableListenableFuture<Result> resultFuture,
        @NonNull Executor callbackExecutor
    ) {
        executeDownloadWork(jobId, bridge, promoter, stoppedFlag, new AtomicBoolean(false), resultFuture, callbackExecutor);
    }

    static void executeDownloadWork(
        @Nullable String jobId,
        @NonNull EngineBridge bridge,
        @Nullable ForegroundPromoter promoter,
        @NonNull AtomicBoolean stoppedFlag,
        @NonNull AtomicBoolean resumedByWorkerFlag,
        @NonNull NativeDownloadEngine.SettableListenableFuture<Result> resultFuture,
        @NonNull Executor callbackExecutor
    ) {
        try {
            if (stoppedFlag.get()) {
                resultFuture.set(Result.retry());
                return;
            }
            if (jobId == null || jobId.isEmpty()) {
                resultFuture.set(Result.success());
                return;
            }
            DownloadCheckpointStore.JobRecord record = bridge.getJobRecord(jobId);
            if (record == null) {
                resultFuture.set(Result.success());
                return;
            }
            if ("completed".equals(record.stage)
                || "cancelled".equals(record.stage)
                || "failed".equals(record.stage)) {
                resultFuture.set(Result.success());
                return;
            }
            // Never auto-resume jobs explicitly paused by the user.
            if ("paused".equals(record.stage) && "Paused by user".equals(record.pauseReason)) {
                resultFuture.set(Result.success());
                return;
            }

            tryPromoteToForeground(record, promoter, callbackExecutor);

            if (stoppedFlag.get()) {
                handleWorkerStopped(jobId, bridge, stoppedFlag, resultFuture, resumedByWorkerFlag.get());
                return;
            }

            if (!NativeDownloadEngine.isRunningStage(record.stage)) {
                boolean resumed = bridge.resumeDownloadInWorker(jobId);
                if (!resumed) {
                    DownloadCheckpointStore.JobRecord latest = bridge.getJobRecord(jobId);
                    resultFuture.set(resultForTerminalRecord(latest, stoppedFlag.get()));
                    return;
                }
                resumedByWorkerFlag.set(true);
            }

            CompletableFuture<DownloadCheckpointStore.JobRecord> completionFuture =
                bridge.awaitJobCompletion(jobId);
            completionFuture.whenComplete((terminalRecord, err) -> {
                if (err != null) {
                    resultFuture.set(Result.retry());
                } else {
                    resultFuture.set(resultForTerminalRecord(terminalRecord, stoppedFlag.get()));
                }
            });
        } catch (Exception e) {
            resultFuture.set(Result.retry());
        }
    }

    static void handleWorkerStopped(
        @Nullable String jobId,
        @Nullable EngineBridge bridge,
        @NonNull AtomicBoolean stoppedFlag,
        @Nullable NativeDownloadEngine.SettableListenableFuture<Result> resultFuture
    ) {
        handleWorkerStopped(jobId, bridge, stoppedFlag, resultFuture, true);
    }

    static void handleWorkerStopped(
        @Nullable String jobId,
        @Nullable EngineBridge bridge,
        @NonNull AtomicBoolean stoppedFlag,
        @Nullable NativeDownloadEngine.SettableListenableFuture<Result> resultFuture,
        boolean ownedByWorker
    ) {
        stoppedFlag.set(true);
        if (ownedByWorker && jobId != null && !jobId.isEmpty() && bridge != null) {
            try {
                DownloadCheckpointStore.JobRecord rec = bridge.getJobRecord(jobId);
                if (rec != null && NativeDownloadEngine.isRunningStage(rec.stage)) {
                    bridge.pauseDownload(jobId, "Resuming…");
                }
            } catch (Exception ignored) {
                /* ignore cleanup errors on stop */
            }
        }
        if (resultFuture != null) {
            resultFuture.set(Result.retry());
        }
    }

    @NonNull
    static Result resultForTerminalRecord(
        @Nullable DownloadCheckpointStore.JobRecord record,
        boolean workerStopped
    ) {
        if (workerStopped) {
            return Result.retry();
        }
        if (record == null) {
            return Result.success();
        }
        if ("completed".equals(record.stage)
            || "cancelled".equals(record.stage)
            || "failed".equals(record.stage)) {
            return Result.success();
        }
        if ("paused".equals(record.stage)) {
            if ("Paused by user".equals(record.pauseReason)) {
                return Result.success();
            }
            return Result.retry();
        }
        return Result.retry();
    }

    static void tryPromoteToForeground(
        @NonNull DownloadCheckpointStore.JobRecord record,
        @Nullable ForegroundPromoter promoter,
        @NonNull Executor executor
    ) {
        if (promoter == null) return;
        try {
            ListenableFuture<Void> fgFuture = promoter.promote(record);
            if (fgFuture != null) {
                fgFuture.addListener(() -> {
                    try {
                        fgFuture.get();
                    } catch (Throwable t) {
                        if (!isForegroundServiceStartNotAllowed(t)) {
                            /* Continue inside WorkManager JobScheduler window */
                        }
                    }
                }, executor);
            }
        } catch (Throwable t) {
            if (!isForegroundServiceStartNotAllowed(t)) {
                /* Continue inside WorkManager JobScheduler window */
            }
        }
    }

    static boolean isForegroundServiceStartNotAllowed(@Nullable Throwable t) {
        Throwable cur = t;
        while (cur != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && cur instanceof ForegroundServiceStartNotAllowedException) {
                return true;
            }
            if (cur instanceof IllegalStateException) {
                return true;
            }
            cur = cur.getCause();
        }
        return false;
    }
}
