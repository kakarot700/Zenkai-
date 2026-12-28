package app.otaku.anime.download;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.Process;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import com.google.common.util.concurrent.ListenableFuture;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

import okhttp3.Call;
import okhttp3.ConnectionPool;
import okhttp3.Dispatcher;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Process-wide singleton native Android download engine.
 *
 * Completely detached from Activity / WebView lifecycles so background
 * downloads survive closing the sheet, rotating, locking the screen, or
 * killing the WebView. Uses OkHttp directly to anime CDNs with CDN Referer /
 * Origin / User-Agent headers, disk-first parallel pools with straggler
 * hedging, atomic JSON checkpointing, Level 1-3 failover, ConnectivityManager
 * auto-pause/resume, and native on-disk remuxing directly into Downloads.
 */
public final class NativeDownloadEngine {

    public interface EventListener {
        void onDownloadEvent(String type, DownloadCheckpointStore.JobRecord record);
    }

    /**
     * Pure-Java ListenableFuture implementation backed by CompletableFuture (API 24+)
     * with zero restricted WorkManager API dependencies.
     */
    public static final class SettableListenableFuture<T> implements ListenableFuture<T> {
        private static final class ListenerEntry {
            final Runnable runnable;
            final Executor executor;

            ListenerEntry(Runnable runnable, Executor executor) {
                this.runnable = runnable;
                this.executor = executor;
            }
        }

        private final CompletableFuture<T> delegate = new CompletableFuture<>();
        private final Object lock = new Object();
        private final List<ListenerEntry> listeners = new ArrayList<>();
        private boolean notified = false;

        public boolean set(@Nullable T value) {
            boolean completed = delegate.complete(value);
            if (completed) {
                notifyListeners();
            }
            return completed;
        }

        public boolean setException(@NonNull Throwable throwable) {
            boolean completed = delegate.completeExceptionally(throwable);
            if (completed) {
                notifyListeners();
            }
            return completed;
        }

        @Override
        public void addListener(@NonNull Runnable listener, @NonNull Executor executor) {
            boolean runNow;
            synchronized (lock) {
                if (notified) {
                    runNow = true;
                } else {
                    listeners.add(new ListenerEntry(listener, executor));
                    runNow = false;
                }
            }
            if (runNow) {
                executeQuietly(listener, executor);
            }
        }

        @Override
        public boolean cancel(boolean mayInterruptIfRunning) {
            boolean cancelled = delegate.cancel(mayInterruptIfRunning);
            if (cancelled) {
                notifyListeners();
            }
            return cancelled;
        }

        @Override
        public boolean isCancelled() {
            return delegate.isCancelled();
        }

        @Override
        public boolean isDone() {
            return delegate.isDone();
        }

        @Override
        public T get() throws InterruptedException, ExecutionException {
            return delegate.get();
        }

        @Override
        public T get(long timeout, @NonNull TimeUnit unit)
            throws InterruptedException, ExecutionException, TimeoutException {
            return delegate.get(timeout, unit);
        }

        private void notifyListeners() {
            List<ListenerEntry> toRun;
            synchronized (lock) {
                if (notified) return;
                notified = true;
                toRun = new ArrayList<>(listeners);
                listeners.clear();
            }
            for (ListenerEntry entry : toRun) {
                executeQuietly(entry.runnable, entry.executor);
            }
        }

        private static void executeQuietly(Runnable runnable, Executor executor) {
            try {
                executor.execute(runnable);
            } catch (Exception ignored) {
                /* ignore listener dispatch errors */
            }
        }
    }

    /**
     * Thread-safe tracker that resolves single-job and batch completion futures
     * when jobs reach terminal states (completed, paused, cancelled, failed).
     */
    static final class CompletionTracker {
        private final Object lock = new Object();
        private final Map<String, List<CompletableFuture<DownloadCheckpointStore.JobRecord>>> waiters =
            new HashMap<>();
        private final Map<String, DownloadCheckpointStore.JobRecord> terminalSnapshots =
            new HashMap<>();

        void markActive(@NonNull String jobId) {
            synchronized (lock) {
                terminalSnapshots.remove(jobId);
            }
        }

        void notifyTerminal(@Nullable DownloadCheckpointStore.JobRecord record) {
            if (record == null || record.jobId == null || record.jobId.isEmpty()) return;
            if (!isTerminalStage(record.stage)) return;
            List<CompletableFuture<DownloadCheckpointStore.JobRecord>> toComplete;
            synchronized (lock) {
                terminalSnapshots.put(record.jobId, record);
                toComplete = waiters.remove(record.jobId);
            }
            if (toComplete != null) {
                for (CompletableFuture<DownloadCheckpointStore.JobRecord> future : toComplete) {
                    future.complete(record);
                }
            }
        }

        @NonNull
        CompletableFuture<DownloadCheckpointStore.JobRecord> awaitJob(
            @Nullable String jobId,
            @Nullable DownloadCheckpointStore.JobRecord currentRecord
        ) {
            if (jobId == null || jobId.isEmpty()) {
                return CompletableFuture.completedFuture(null);
            }
            synchronized (lock) {
                if (currentRecord != null && isTerminalStage(currentRecord.stage)) {
                    terminalSnapshots.put(jobId, currentRecord);
                    return CompletableFuture.completedFuture(currentRecord);
                }
                if (currentRecord == null) {
                    DownloadCheckpointStore.JobRecord snapshot = terminalSnapshots.get(jobId);
                    return CompletableFuture.completedFuture(snapshot);
                }
                // Job is currently active/running: register waiter.
                CompletableFuture<DownloadCheckpointStore.JobRecord> future = new CompletableFuture<>();
                List<CompletableFuture<DownloadCheckpointStore.JobRecord>> list =
                    waiters.computeIfAbsent(jobId, k -> new ArrayList<>());
                list.add(future);
                return future;
            }
        }

        @NonNull
        CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> awaitBatch(
            @Nullable Collection<String> jobIds,
            @NonNull Map<String, DownloadCheckpointStore.JobRecord> activeJobs
        ) {
            if (jobIds == null || jobIds.isEmpty()) {
                return CompletableFuture.completedFuture(Collections.emptyMap());
            }
            List<String> uniqueIds = new ArrayList<>();
            Map<String, CompletableFuture<DownloadCheckpointStore.JobRecord>> perJobFutures = new HashMap<>();
            for (String id : jobIds) {
                if (id == null || id.isEmpty() || perJobFutures.containsKey(id)) continue;
                uniqueIds.add(id);
                perJobFutures.put(id, awaitJob(id, activeJobs.get(id)));
            }
            if (uniqueIds.isEmpty()) {
                return CompletableFuture.completedFuture(Collections.emptyMap());
            }

            CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> combined =
                new CompletableFuture<>();
            Map<String, DownloadCheckpointStore.JobRecord> results = new ConcurrentHashMap<>();
            AtomicInteger remaining = new AtomicInteger(uniqueIds.size());

            for (String id : uniqueIds) {
                CompletableFuture<DownloadCheckpointStore.JobRecord> f = perJobFutures.get(id);
                if (f == null) continue;
                f.whenComplete((rec, err) -> {
                    if (rec != null) {
                        results.put(id, rec);
                    }
                    if (remaining.decrementAndGet() == 0) {
                        combined.complete(new HashMap<>(results));
                    }
                });
            }
            return combined;
        }
    }

    private static final class JobControl {
        final AtomicBoolean paused = new AtomicBoolean(false);
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final AtomicBoolean running = new AtomicBoolean(false);
        final AtomicBoolean allowForegroundService = new AtomicBoolean(true);
        final Set<Call> inflightCalls = Collections.newSetFromMap(new ConcurrentHashMap<>());

        void cancelInflight() {
            for (Call call : inflightCalls) {
                try {
                    call.cancel();
                } catch (Exception ignored) {
                    /* ignore */
                }
            }
            inflightCalls.clear();
        }
    }

    private enum FetchMode {
        CDN,
        PLAIN,
        RELAY
    }

    private static final long PROGRESS_THROTTLE_MS = 220L;
    private static final long NOTIFICATION_THROTTLE_MS = 650L;
    private static final long RANGE_CHUNK_BYTES = 2L * 1024L * 1024L; // 2 MB range chunks
    private static final long HEDGE_DELAY_MS = 2_200L;
    private static final int IO_BUFFER_BYTES = 128 * 1024;
    private static final int FETCH_BUFFER_BYTES = 64 * 1024;
    private static final int MAX_PROVIDER_FAILOVERS = 4;

    private static volatile NativeDownloadEngine instance;

    private final Context appContext;
    private final File workRootDir;
    private final DownloadCheckpointStore checkpointStore;
    private final OkHttpClient httpClient;
    private final ExecutorService jobCoordinator =
        Executors.newCachedThreadPool(backgroundThreadFactory("ZenkaiDlCoord"));
    private final Map<String, DownloadCheckpointStore.JobRecord> jobs = new ConcurrentHashMap<>();
    private final Map<String, JobControl> controls = new ConcurrentHashMap<>();
    private final CompletionTracker completionTracker = new CompletionTracker();
    private final Set<EventListener> listeners = new CopyOnWriteArraySet<>();
    private final Map<String, byte[]> aesKeyCache = new ConcurrentHashMap<>();
    private final Map<String, FetchMode> hostFetchModeCache = new ConcurrentHashMap<>();
    private final Map<String, Long> lastEventEmitMs = new ConcurrentHashMap<>();
    private final Map<String, Long> lastNotifEmitMs = new ConcurrentHashMap<>();

    private volatile boolean networkAvailable = true;
    private boolean networkCallbackRegistered = false;

    private NativeDownloadEngine(Context context) {
        this.appContext = context.getApplicationContext();
        this.workRootDir = new File(appContext.getFilesDir(), "zenkai_downloads");
        if (!workRootDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            workRootDir.mkdirs();
        }
        this.checkpointStore = new DownloadCheckpointStore(workRootDir);
        Dispatcher dispatcher = new Dispatcher();
        dispatcher.setMaxRequests(64);
        dispatcher.setMaxRequestsPerHost(32);
        this.httpClient = new OkHttpClient.Builder()
            .dispatcher(dispatcher)
            .connectionPool(new ConnectionPool(32, 60, TimeUnit.SECONDS))
            .protocols(Arrays.asList(Protocol.HTTP_2, Protocol.HTTP_1_1))
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(25, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .retryOnConnectionFailure(true)
            .build();

        restorePersistedJobs();
        registerNetworkCallback();
    }

    public static NativeDownloadEngine getInstance(Context context) {
        if (instance == null) {
            synchronized (NativeDownloadEngine.class) {
                if (instance == null) {
                    instance = new NativeDownloadEngine(context);
                }
            }
        }
        return instance;
    }

    public void addListener(EventListener listener) {
        if (listener != null) listeners.add(listener);
    }

    public void removeListener(EventListener listener) {
        if (listener != null) listeners.remove(listener);
    }

    public DownloadCheckpointStore.JobRecord getJobRecord(String jobId) {
        if (jobId == null) return null;
        return jobs.get(jobId);
    }

    public List<DownloadCheckpointStore.JobRecord> listJobs() {
        List<DownloadCheckpointStore.JobRecord> list = new ArrayList<>(jobs.values());
        Collections.sort(list, (a, b) -> Long.compare(b.updatedAt, a.updatedAt));
        return list;
    }

    @Nullable
    public DownloadCheckpointStore.JobRecord getPrimaryRunningJob() {
        return selectPrimaryRunningJob(listJobs());
    }

    @Nullable
    public DownloadCheckpointStore.JobRecord getPrimaryPausedJob() {
        return selectPrimaryPausedJob(listJobs());
    }

    @Nullable
    public DownloadCheckpointStore.JobRecord getPrimaryActiveOrPausedJob() {
        DownloadCheckpointStore.JobRecord running = getPrimaryRunningJob();
        return running != null ? running : getPrimaryPausedJob();
    }

    @Nullable
    static DownloadCheckpointStore.JobRecord selectPrimaryRunningJob(
        @Nullable List<DownloadCheckpointStore.JobRecord> records
    ) {
        if (records == null || records.isEmpty()) return null;
        DownloadCheckpointStore.JobRecord best = null;
        for (DownloadCheckpointStore.JobRecord rec : records) {
            if (rec != null && isRunningStage(rec.stage)) {
                if (best == null || rec.updatedAt > best.updatedAt) {
                    best = rec;
                }
            }
        }
        return best;
    }

    @Nullable
    static DownloadCheckpointStore.JobRecord selectPrimaryPausedJob(
        @Nullable List<DownloadCheckpointStore.JobRecord> records
    ) {
        if (records == null || records.isEmpty()) return null;
        DownloadCheckpointStore.JobRecord best = null;
        for (DownloadCheckpointStore.JobRecord rec : records) {
            if (rec != null && "paused".equals(rec.stage)) {
                if (best == null || rec.updatedAt > best.updatedAt) {
                    best = rec;
                }
            }
        }
        return best;
    }

    @NonNull
    public CompletableFuture<DownloadCheckpointStore.JobRecord> awaitJobCompletion(@Nullable String jobId) {
        return completionTracker.awaitJob(jobId, jobId != null ? jobs.get(jobId) : null);
    }

    @NonNull
    public CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> awaitBatchCompletion(
        @Nullable Collection<String> jobIds
    ) {
        return completionTracker.awaitBatch(jobIds, jobs);
    }

    public List<String> pauseAllRunningJobs(String reason) {
        List<String> pausedIds = new ArrayList<>();
        String effectiveReason = reason != null && !reason.isEmpty() ? reason : "Resuming…";
        for (DownloadCheckpointStore.JobRecord rec : listJobs()) {
            if (rec != null && isRunningStage(rec.stage)) {
                if (pauseDownload(rec.jobId, effectiveReason)) {
                    pausedIds.add(rec.jobId);
                }
            }
        }
        return pausedIds;
    }

    public DownloadCheckpointStore.JobRecord startDownload(DownloadCheckpointStore.JobRecord record)
        throws IOException {
        return startDownload(record, true);
    }

    public DownloadCheckpointStore.JobRecord startDownloadInWorker(DownloadCheckpointStore.JobRecord record)
        throws IOException {
        return startDownload(record, false);
    }

    private DownloadCheckpointStore.JobRecord startDownload(
        DownloadCheckpointStore.JobRecord record,
        boolean allowForegroundService
    ) throws IOException {
        if (record == null || record.jobId == null || record.jobId.isEmpty()) {
            throw new IOException("Missing download jobId.");
        }
        String primaryUrl = firstNonEmpty(record.mediaUrl, record.playlistUrl, record.activeUrl);
        if (!DownloadUrlValidator.isSafePublicHttpsUrl(primaryUrl)) {
            throw new IOException("Only public HTTPS download URLs are permitted.");
        }
        if (record.subtitleUrl != null && !record.subtitleUrl.isEmpty()
            && !DownloadUrlValidator.isSafePublicHttpsUrl(record.subtitleUrl)) {
            record.subtitleUrl = null;
        }
        if (!DownloadUrlValidator.hasEnoughStorage(appContext, DownloadUrlValidator.MIN_FREE_STORAGE_BYTES)) {
            throw new IOException("Not enough free storage space to download this episode.");
        }

        record.activeUrl = primaryUrl;
        record.filename = DownloadUrlValidator.sanitizeFilename(record.filename, "zenkai-episode.mp4");
        record.mimeType = DownloadUrlValidator.sanitizeMimeType(record.mimeType);
        record.stage = "resolving";
        record.pauseReason = null;
        record.errorMessage = null;
        record.createdAt = System.currentTimeMillis();
        record.updatedAt = record.createdAt;

        jobs.put(record.jobId, record);
        checkpointStore.save(record);

        JobControl control = controls.computeIfAbsent(record.jobId, k -> new JobControl());
        control.paused.set(false);
        control.cancelled.set(false);
        control.allowForegroundService.set(allowForegroundService);
        completionTracker.markActive(record.jobId);

        emitEvent("state", record, true);
        if (allowForegroundService) {
            ZenkaiDownloadService.ensureRunning(appContext);
            ZenkaiDownloadWorker.enqueue(appContext, record.jobId);
        }
        launchJobWorker(record, control);
        return record;
    }

    public boolean pauseDownload(String jobId, String reason) {
        DownloadCheckpointStore.JobRecord record = jobs.get(jobId);
        if (record == null) return false;
        if ("completed".equals(record.stage) || "cancelled".equals(record.stage) || "failed".equals(record.stage)) {
            return false;
        }
        JobControl control = controls.computeIfAbsent(jobId, k -> new JobControl());
        control.paused.set(true);
        control.cancelInflight();
        record.stage = "paused";
        record.pauseReason = reason != null && !reason.isEmpty() ? reason : "Paused by user";
        record.speedBytesPerSec = 0.0;
        record.etaSeconds = -1.0;
        checkpointStore.save(record);
        completionTracker.notifyTerminal(record);
        emitEvent("state", record, true);
        syncServiceAndNotifications();
        return true;
    }

    public boolean resumeDownload(String jobId) {
        return resumeDownload(jobId, true);
    }

    public boolean resumeDownloadInWorker(String jobId) {
        return resumeDownload(jobId, false);
    }

    private boolean resumeDownload(String jobId, boolean allowForegroundService) {
        DownloadCheckpointStore.JobRecord record = jobs.get(jobId);
        if (record == null) return false;
        if ("completed".equals(record.stage) || "cancelled".equals(record.stage)) {
            return false;
        }
        if (!DownloadUrlValidator.hasEnoughStorage(appContext, DownloadUrlValidator.MIN_FREE_STORAGE_BYTES)) {
            record.stage = "failed";
            record.errorMessage = "Not enough free storage space to resume this download.";
            checkpointStore.save(record);
            completionTracker.notifyTerminal(record);
            emitEvent("error", record, true);
            syncServiceAndNotifications();
            return false;
        }
        JobControl control = controls.computeIfAbsent(jobId, k -> new JobControl());
        control.paused.set(false);
        control.cancelled.set(false);
        control.allowForegroundService.set(allowForegroundService);
        record.pauseReason = null;
        record.errorMessage = null;
        if ("paused".equals(record.stage) || "failed".equals(record.stage)) {
            record.stage = record.totalUnits > 0 ? "downloading" : "resolving";
        }
        checkpointStore.save(record);
        completionTracker.markActive(jobId);
        emitEvent("state", record, true);
        if (allowForegroundService) {
            ZenkaiDownloadService.ensureRunning(appContext);
            ZenkaiDownloadWorker.enqueue(appContext, jobId);
        }
        launchJobWorker(record, control);
        return true;
    }

    public boolean cancelDownload(String jobId) {
        DownloadCheckpointStore.JobRecord record = jobs.get(jobId);
        if (record == null) return false;
        JobControl control = controls.computeIfAbsent(jobId, k -> new JobControl());
        control.cancelled.set(true);
        control.paused.set(false);
        control.cancelInflight();
        record.stage = "cancelled";
        record.pauseReason = null;
        record.speedBytesPerSec = 0.0;
        record.etaSeconds = -1.0;
        jobs.remove(jobId);
        controls.remove(jobId);
        checkpointStore.delete(jobId);
        ZenkaiDownloadWorker.cancel(appContext, jobId);
        cleanupJobDir(jobId);
        completionTracker.notifyTerminal(record);
        emitEvent("state", record, true);
        syncServiceAndNotifications();
        return true;
    }

    private void launchJobWorker(DownloadCheckpointStore.JobRecord record, JobControl control) {
        if (!control.running.compareAndSet(false, true)) {
            return;
        }
        jobCoordinator.execute(() -> {
            try {
                executeJob(record, control);
            } finally {
                control.running.set(false);
                if (isTerminalStage(record.stage)) {
                    completionTracker.notifyTerminal(record);
                }
                syncServiceAndNotifications();
            }
        });
    }

    private boolean hasForegroundServiceEligibleRunningJob() {
        for (DownloadCheckpointStore.JobRecord rec : jobs.values()) {
            if (rec != null && isRunningStage(rec.stage)) {
                JobControl control = controls.get(rec.jobId);
                if (control == null || control.allowForegroundService.get()) {
                    return true;
                }
            }
        }
        return false;
    }

    private void syncServiceAndNotifications() {
        DownloadCheckpointStore.JobRecord running = getPrimaryRunningJob();
        if (running != null) {
            if (hasForegroundServiceEligibleRunningJob()) {
                ZenkaiDownloadService.ensureRunning(appContext);
            }
            return;
        }
        // No active running jobs remain: stop foreground service and show non-foreground paused notification if needed.
        ZenkaiDownloadService.notifyStopIfIdle(appContext);
        DownloadCheckpointStore.JobRecord paused = getPrimaryPausedJob();
        if (paused != null) {
            ZenkaiDownloadService.postPausedNotification(appContext, paused);
        } else {
            ZenkaiDownloadService.cancelProgressNotification(appContext);
        }
    }

    private void executeJob(DownloadCheckpointStore.JobRecord record, JobControl control) {
        File jobDir = jobWorkDir(record.jobId);
        if (!jobDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            jobDir.mkdirs();
        }

        try {
            if (control.cancelled.get() || control.paused.get()) return;

            if (!networkAvailable) {
                pauseDownload(record.jobId, "Waiting for connection…");
                return;
            }

            record.stage = "preparing";
            checkpointStore.save(record);
            emitEvent("state", record, true);

            String currentUrl = firstNonEmpty(record.mediaUrl, record.playlistUrl, record.activeUrl);
            if (!DownloadUrlValidator.isSafePublicHttpsUrl(currentUrl)) {
                throw new IOException("No valid public HTTPS stream URL available.");
            }

            // Determine whether target is HLS playlist or progressive MP4
            ProbeResult probe = probeTarget(record, currentUrl, control);
            if (control.cancelled.get() || control.paused.get()) return;

            NativeMp4Remuxer.CommitResult commit;
            if (probe.isHls) {
                record.mode = "hls";
                commit = runHlsDownload(record, control, jobDir, probe.resolvedUrl, probe.playlistText);
            } else {
                record.mode = "progressive";
                commit = runProgressiveDownload(record, control, jobDir, probe.resolvedUrl, probe.contentLength, probe.acceptsRanges);
            }

            if (control.cancelled.get() || control.paused.get()) return;

            // Optional .vtt subtitles saved alongside the MP4
            if (record.subtitleUrl != null && DownloadUrlValidator.isSafePublicHttpsUrl(record.subtitleUrl)) {
                try {
                    byte[] subBytes = fetchBytesWithFallback(record, record.subtitleUrl, control, null);
                    if (subBytes != null && subBytes.length > 0) {
                        String vttName = record.filename.replaceAll("\\.mp4$", "") + ".vtt";
                        NativeMp4Remuxer.commitBytesToDownloads(appContext, jobDir, subBytes, vttName, "text/vtt");
                    }
                } catch (Exception ignored) {
                    /* Subtitle save failure must not fail the main MP4 download */
                }
            }

            record.stage = "completed";
            record.percent = 100;
            record.outputUri = commit.uri;
            record.filename = commit.filename;
            record.bytesDownloaded = commit.bytes;
            record.totalBytes = commit.bytes;
            record.speedBytesPerSec = 0.0;
            record.etaSeconds = 0.0;
            checkpointStore.delete(record.jobId);
            cleanupJobDir(record.jobId);
            ZenkaiDownloadWorker.cancel(appContext, record.jobId);

            jobs.remove(record.jobId);
            controls.remove(record.jobId);
            completionTracker.notifyTerminal(record);
            emitEvent("complete", record, true);
            ZenkaiDownloadService.postCompletionNotification(
                appContext,
                record,
                true,
                "Saved " + commit.filename + " to Downloads"
            );
        } catch (PausedException paused) {
            if (!control.cancelled.get() && !"paused".equals(record.stage)) {
                pauseDownload(record.jobId, paused.getMessage());
            }
        } catch (CancelledException cancelled) {
            // Already cleaned up
        } catch (Exception err) {
            if (control.cancelled.get()) return;
            if (!networkAvailable) {
                pauseDownload(record.jobId, "Waiting for connection…");
                return;
            }
            record.stage = "failed";
            record.errorMessage = err.getMessage() != null && !err.getMessage().isEmpty()
                ? err.getMessage()
                : "Download failed unexpectedly.";
            record.speedBytesPerSec = 0.0;
            record.etaSeconds = -1.0;
            checkpointStore.save(record);
            ZenkaiDownloadWorker.cancel(appContext, record.jobId);
            completionTracker.notifyTerminal(record);
            emitEvent("error", record, true);
            ZenkaiDownloadService.postCompletionNotification(appContext, record, false, record.errorMessage);
        }
    }

    private static final class ProbeResult {
        final boolean isHls;
        final String resolvedUrl;
        final String playlistText;
        final long contentLength;
        final boolean acceptsRanges;

        ProbeResult(boolean isHls, String resolvedUrl, String playlistText, long contentLength, boolean acceptsRanges) {
            this.isHls = isHls;
            this.resolvedUrl = resolvedUrl;
            this.playlistText = playlistText;
            this.contentLength = contentLength;
            this.acceptsRanges = acceptsRanges;
        }
    }

    private ProbeResult probeTarget(
        DownloadCheckpointStore.JobRecord record,
        String url,
        JobControl control
    ) throws IOException, PausedException, CancelledException {
        boolean looksLikeM3u8 = url.toLowerCase(Locale.ROOT).contains(".m3u8");
        if (looksLikeM3u8) {
            return resolveHlsManifest(record, url, control);
        }

        // Probe headers via HEAD / range 0-0 to check progressive MP4 vs HLS
        try (Response res = executeRequestWithFallback(record, url, control, "bytes=0-1023")) {
            String contentType = res.header("Content-Type", "");
            if (contentType != null && (contentType.contains("mpegurl") || contentType.contains("m3u8"))) {
                return resolveHlsManifest(record, url, control);
            }
            byte[] sniff = res.body() != null ? res.body().bytes() : new byte[0];
            String prefix = new String(sniff, 0, Math.min(sniff.length, 64), StandardCharsets.UTF_8);
            if (HlsPlaylistParser.isHlsPlaylist(prefix)) {
                return resolveHlsManifest(record, url, control);
            }

            long totalLength = -1L;
            boolean acceptsRanges = false;
            String contentRange = res.header("Content-Range");
            if (res.code() == 206 && contentRange != null) {
                acceptsRanges = true;
                int slash = contentRange.lastIndexOf('/');
                if (slash >= 0) {
                    try {
                        totalLength = Long.parseLong(contentRange.substring(slash + 1).trim());
                    } catch (NumberFormatException ignored) {
                        /* ignore */
                    }
                }
            } else {
                String cl = res.header("Content-Length");
                if (cl != null) {
                    try {
                        totalLength = Long.parseLong(cl.trim());
                    } catch (NumberFormatException ignored) {
                        /* ignore */
                    }
                }
                String ar = res.header("Accept-Ranges", "");
                acceptsRanges = ar != null && ar.toLowerCase(Locale.ROOT).contains("bytes");
            }
            return new ProbeResult(false, url, null, totalLength, acceptsRanges);
        }
    }

    private ProbeResult resolveHlsManifest(
        DownloadCheckpointStore.JobRecord record,
        String manifestUrl,
        JobControl control
    ) throws IOException, PausedException, CancelledException {
        byte[] bytes = fetchBytesWithFallback(record, manifestUrl, control, null);
        String text = new String(bytes, StandardCharsets.UTF_8);
        if (!HlsPlaylistParser.isHlsPlaylist(text)) {
            throw new IOException("Stream source did not return a valid HLS playlist.");
        }
        if (HlsPlaylistParser.isMasterPlaylist(text)) {
            List<HlsPlaylistParser.Variant> variants = HlsPlaylistParser.parseMasterVariants(manifestUrl, text);
            HlsPlaylistParser.Variant chosen = HlsPlaylistParser.pickVariant(
                variants,
                record.quality,
                record.maxHeight > 0 ? record.maxHeight : 1080
            );
            if (chosen == null) {
                throw new IOException("No playable quality variant found in HLS playlist.");
            }
            record.mediaUrl = chosen.url;
            if (chosen.height > 0) {
                record.quality = chosen.height;
            }
            byte[] mediaBytes = fetchBytesWithFallback(record, chosen.url, control, null);
            String mediaText = new String(mediaBytes, StandardCharsets.UTF_8);
            return new ProbeResult(true, chosen.url, mediaText, -1L, false);
        }
        return new ProbeResult(true, manifestUrl, text, -1L, false);
    }

    private NativeMp4Remuxer.CommitResult runHlsDownload(
        DownloadCheckpointStore.JobRecord record,
        JobControl control,
        File jobDir,
        String activeMediaUrl,
        String initialPlaylistText
    ) throws IOException, PausedException, CancelledException {
        HlsPlaylistParser.MediaPlaylist playlist = HlsPlaylistParser.parseMediaPlaylist(
            activeMediaUrl,
            initialPlaylistText,
            record.clipStartSec,
            record.clipEndSec
        );
        if (playlist.segments.isEmpty()) {
            throw new IOException("HLS playlist contains no downloadable segments.");
        }

        int totalSegments = playlist.segments.size();
        record.totalUnits = totalSegments;
        record.stage = "downloading";
        checkpointStore.save(record);
        emitEvent("state", record, true);

        // Download EXT-X-MAP init segment if present
        File initFile = null;
        String firstMapUri = playlist.segments.get(0).mapUri;
        if (firstMapUri != null && DownloadUrlValidator.isSafePublicHttpsUrl(firstMapUri)) {
            initFile = new File(jobDir, "init.mp4");
            if (!initFile.exists() || initFile.length() == 0) {
                byte[] initBytes = fetchBytesWithFallback(record, firstMapUri, control, null);
                try (FileOutputStream fos = new FileOutputStream(initFile)) {
                    fos.write(initBytes);
                }
            }
        }

        int concurrency = concurrencyForSpeedMode(record.speedMode);
        ExecutorService pool =
            Executors.newFixedThreadPool(concurrency, backgroundThreadFactory("ZenkaiDlHls"));
        ExecutorService hedgePool =
            Executors.newCachedThreadPool(backgroundThreadFactory("ZenkaiDlHedge"));
        long startWallMs = System.currentTimeMillis();
        AtomicLong sessionBytes = new AtomicLong(0L);
        int failoversUsed = 0;

        try {
            List<HlsPlaylistParser.Segment> currentSegments = playlist.segments;
            long mediaSeq = playlist.mediaSequence;

            // Track segment files by index on disk
            File[] segmentFiles = new File[totalSegments];
            for (int i = 0; i < totalSegments; i++) {
                segmentFiles[i] = new File(jobDir, String.format(Locale.US, "seg_%05d.bin", i));
            }

            // Continuous sliding-window work-stealing pool (no batch-of-N barriers).
            // Workers pull the next incomplete segment immediately upon finishing;
            // only a fatal segment error triggers a wave stop for token refresh / failover.
            int startCursor = 0;
            for (;;) {
                checkPauseOrCancel(control);

                final AtomicInteger nextCursor = new AtomicInteger(startCursor);
                final AtomicBoolean waveFailed = new AtomicBoolean(false);
                final AtomicBoolean needTokenRefresh = new AtomicBoolean(false);
                final AtomicReference<Throwable> waveError = new AtomicReference<>(null);
                final List<HlsPlaylistParser.Segment> waveSegments = currentSegments;
                final long waveMediaSeq = mediaSeq;

                int workerCount = Math.min(concurrency, Math.max(1, totalSegments - startCursor));
                List<Future<?>> workerFutures = new ArrayList<>(workerCount);
                for (int w = 0; w < workerCount; w++) {
                    workerFutures.add(pool.submit(() -> {
                        while (!waveFailed.get()) {
                            try {
                                checkPauseOrCancel(control);
                            } catch (PausedException | CancelledException stop) {
                                waveError.compareAndSet(null, stop);
                                waveFailed.set(true);
                                return;
                            }

                            int segIdx = nextCursor.getAndIncrement();
                            if (segIdx >= totalSegments) {
                                return;
                            }
                            if (record.completedIndices.contains(segIdx)
                                && segmentFiles[segIdx].exists()
                                && segmentFiles[segIdx].length() > 0) {
                                continue;
                            }
                            HlsPlaylistParser.Segment seg = segIdx < waveSegments.size()
                                ? waveSegments.get(segIdx)
                                : null;
                            if (seg == null) {
                                continue;
                            }

                            long seqNum = waveMediaSeq + segIdx;
                            File outFile = segmentFiles[segIdx];
                            try {
                                byte[] raw = downloadWithHedging(record, seg.url, control, hedgePool);
                                if (seg.keyUri != null && !seg.keyUri.isEmpty()) {
                                    raw = decryptAes128(record, raw, seg.keyUri, seg.keyIvHex, seqNum, control);
                                }
                                try (FileOutputStream fos = new FileOutputStream(outFile)) {
                                    fos.write(raw);
                                }
                                int completedNow;
                                synchronized (record) {
                                    record.completedIndices.add(segIdx);
                                    record.completedCount = record.completedIndices.size();
                                    completedNow = record.completedCount;
                                    record.bytesDownloaded += raw.length;
                                    record.elapsedSeconds = Math.max(record.elapsedSeconds, seg.startSec + seg.durationSec);
                                    long added = sessionBytes.addAndGet(raw.length);
                                    updateMetrics(record, added, startWallMs, completedNow, totalSegments);
                                }
                                if (completedNow % 8 == 0 || completedNow == totalSegments) {
                                    checkpointStore.save(record);
                                }
                                emitEvent("progress", record, false);
                            } catch (PausedException | CancelledException stop) {
                                waveError.compareAndSet(null, stop);
                                waveFailed.set(true);
                                return;
                            } catch (HttpStatusException hse) {
                                if (hse.statusCode == 403 || hse.statusCode == 410) {
                                    needTokenRefresh.set(true);
                                }
                                waveError.compareAndSet(null, hse);
                                waveFailed.set(true);
                                return;
                            } catch (Throwable err) {
                                waveError.compareAndSet(null, err);
                                waveFailed.set(true);
                                return;
                            }
                        }
                    }));
                }

                for (Future<?> f : workerFutures) {
                    try {
                        f.get();
                    } catch (ExecutionException ee) {
                        waveError.compareAndSet(null, ee.getCause() != null ? ee.getCause() : ee);
                        waveFailed.set(true);
                    } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        throw new PausedException("Download interrupted");
                    }
                }

                Throwable err = waveError.get();
                if (err == null) {
                    break;
                }
                if (err instanceof PausedException) throw (PausedException) err;
                if (err instanceof CancelledException) throw (CancelledException) err;

                checkPauseOrCancel(control);
                if (!networkAvailable) {
                    throw new PausedException("Waiting for connection…");
                }
                IOException batchError = err instanceof IOException
                    ? (IOException) err
                    : new IOException(err.getMessage() != null ? err.getMessage() : "Segment download failed", err);

                if (failoversUsed >= MAX_PROVIDER_FAILOVERS) {
                    throw batchError;
                }
                failoversUsed++;

                ProbeResult replacement = null;
                if (needTokenRefresh.get()) {
                    replacement = attemptTokenRefresh(record, control);
                }
                if (replacement == null) {
                    replacement = attemptProviderFailover(record, control);
                }
                if (replacement == null || !replacement.isHls) {
                    throw batchError;
                }

                HlsPlaylistParser.MediaPlaylist nextPl = HlsPlaylistParser.parseMediaPlaylist(
                    replacement.resolvedUrl,
                    replacement.playlistText,
                    record.clipStartSec,
                    record.clipEndSec
                );
                if (nextPl.segments.isEmpty()) {
                    throw new IOException("Failover source returned an empty playlist.");
                }

                int alignedIdx = HlsPlaylistParser.findAlignedSegmentIndex(nextPl.segments, record.elapsedSeconds);
                currentSegments = nextPl.segments;
                mediaSeq = nextPl.mediaSequence;
                int nextIncomplete = 0;
                while (nextIncomplete < totalSegments && record.completedIndices.contains(nextIncomplete)) {
                    nextIncomplete++;
                }
                startCursor = Math.min(nextIncomplete, Math.max(0, alignedIdx));
                checkpointStore.save(record);
            }

            checkPauseOrCancel(control);
            record.stage = "saving";
            record.percent = 99;
            checkpointStore.save(record);
            emitEvent("state", record, true);

            List<File> orderedFiles = new ArrayList<>(totalSegments);
            for (int i = 0; i < totalSegments; i++) {
                if (segmentFiles[i].exists() && segmentFiles[i].length() > 0) {
                    orderedFiles.add(segmentFiles[i]);
                }
            }
            return NativeMp4Remuxer.remuxSegmentsAndCommit(
                appContext,
                jobDir,
                initFile,
                orderedFiles,
                record.filename,
                record.mimeType
            );
        } finally {
            hedgePool.shutdownNow();
            pool.shutdownNow();
        }
    }

    private NativeMp4Remuxer.CommitResult runProgressiveDownload(
        DownloadCheckpointStore.JobRecord record,
        JobControl control,
        File jobDir,
        String targetUrl,
        long contentLength,
        boolean acceptsRanges
    ) throws IOException, PausedException, CancelledException {
        if (contentLength > 0 && !DownloadUrlValidator.hasEnoughStorage(appContext, contentLength)) {
            throw new IOException("Not enough free storage space for this file.");
        }

        File outFile = new File(jobDir, "progressive.mp4");
        record.stage = "downloading";
        record.totalBytes = Math.max(0L, contentLength);
        long startWallMs = System.currentTimeMillis();
        AtomicLong sessionBytes = new AtomicLong(0L);

        if (acceptsRanges && contentLength > RANGE_CHUNK_BYTES) {
            int totalChunks = (int) ((contentLength + RANGE_CHUNK_BYTES - 1L) / RANGE_CHUNK_BYTES);
            record.totalUnits = totalChunks;
            checkpointStore.save(record);
            emitEvent("state", record, true);

            int concurrency = rangeConcurrencyForSpeedMode(record.speedMode);
            ExecutorService pool =
                Executors.newFixedThreadPool(concurrency, backgroundThreadFactory("ZenkaiDlRange"));
            try (RandomAccessFile sharedRaf = new RandomAccessFile(outFile, "rw")) {
                sharedRaf.setLength(contentLength);
                final FileChannel channel = sharedRaf.getChannel();
                final AtomicInteger nextChunk = new AtomicInteger(0);
                final AtomicReference<Throwable> rangeError = new AtomicReference<>(null);

                int workerCount = Math.min(concurrency, totalChunks);
                List<Future<?>> futures = new ArrayList<>(workerCount);
                for (int w = 0; w < workerCount; w++) {
                    futures.add(pool.submit(() -> {
                        while (rangeError.get() == null) {
                            try {
                                checkPauseOrCancel(control);
                            } catch (PausedException | CancelledException stop) {
                                rangeError.compareAndSet(null, stop);
                                return;
                            }
                            int chunkIdx = nextChunk.getAndIncrement();
                            if (chunkIdx >= totalChunks) return;
                            if (record.completedIndices.contains(chunkIdx)) continue;

                            long startByte = chunkIdx * RANGE_CHUNK_BYTES;
                            long endByte = Math.min(contentLength - 1L, startByte + RANGE_CHUNK_BYTES - 1L);
                            String rangeHeader = "bytes=" + startByte + "-" + endByte;
                            try {
                                byte[] chunkBytes = fetchBytesWithFallback(record, targetUrl, control, rangeHeader);
                                ByteBuffer bb = ByteBuffer.wrap(chunkBytes);
                                long pos = startByte;
                                while (bb.hasRemaining()) {
                                    pos += channel.write(bb, pos);
                                }
                                int completedNow;
                                synchronized (record) {
                                    record.completedIndices.add(chunkIdx);
                                    record.completedCount = record.completedIndices.size();
                                    completedNow = record.completedCount;
                                    record.bytesDownloaded += chunkBytes.length;
                                    long added = sessionBytes.addAndGet(chunkBytes.length);
                                    updateMetrics(record, added, startWallMs, completedNow, totalChunks);
                                }
                                if (completedNow % 4 == 0 || completedNow == totalChunks) {
                                    checkpointStore.save(record);
                                }
                                emitEvent("progress", record, false);
                            } catch (Throwable err) {
                                rangeError.compareAndSet(null, err);
                                return;
                            }
                        }
                    }));
                }
                for (Future<?> f : futures) {
                    try {
                        f.get();
                    } catch (ExecutionException ee) {
                        rangeError.compareAndSet(null, ee.getCause() != null ? ee.getCause() : ee);
                    } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        throw new PausedException("Download interrupted");
                    }
                }
                Throwable err = rangeError.get();
                if (err != null) {
                    if (err instanceof PausedException) throw (PausedException) err;
                    if (err instanceof CancelledException) throw (CancelledException) err;
                    if (err instanceof IOException) throw (IOException) err;
                    throw new IOException(err.getMessage() != null ? err.getMessage() : "Range download failed", err);
                }
            } finally {
                pool.shutdownNow();
            }
        } else {
            // Single streaming download with byte-offset resume if partial exists
            long resumeFrom = outFile.exists() ? outFile.length() : 0L;
            String rangeHeader = (acceptsRanges && resumeFrom > 0) ? "bytes=" + resumeFrom + "-" : null;
            record.totalUnits = 1;
            emitEvent("state", record, true);

            try (Response res = executeRequestWithFallback(record, targetUrl, control, rangeHeader)) {
                ResponseBody body = res.body();
                if (body == null) throw new IOException("Empty media response body.");
                boolean append = (rangeHeader != null && res.code() == 206);
                if (!append) resumeFrom = 0L;
                record.bytesDownloaded = resumeFrom;

                byte[] buf = new byte[IO_BUFFER_BYTES];
                try (
                    InputStream in = body.byteStream();
                    BufferedOutputStream bos = new BufferedOutputStream(new FileOutputStream(outFile, append), IO_BUFFER_BYTES)
                ) {
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        checkPauseOrCancel(control);
                        bos.write(buf, 0, n);
                        record.bytesDownloaded += n;
                        long added = sessionBytes.addAndGet(n);
                        int pct = contentLength > 0
                            ? (int) Math.min(99, (record.bytesDownloaded * 100L) / contentLength)
                            : 50;
                        record.percent = pct;
                        updateMetrics(record, added, startWallMs, pct, 100);
                        emitEvent("progress", record, false);
                    }
                    bos.flush();
                }
            }
        }

        checkPauseOrCancel(control);
        record.stage = "saving";
        record.percent = 99;
        checkpointStore.save(record);
        emitEvent("state", record, true);

        return NativeMp4Remuxer.commitFileToDownloads(appContext, outFile, record.filename, record.mimeType);
    }

    interface AbortChecker {
        void check() throws PausedException, CancelledException;
    }

    interface CancellableFetchTask {
        byte[] execute(AtomicReference<Call> callSlot) throws Exception;
    }

    /**
     * Straggler hedging: starts primary fetch on a dedicated fetchPool separate
     * from the bounded outer segment worker pool; if it exceeds HEDGE_DELAY_MS,
     * launches a hedged retry, wakes immediately via CountDownLatch, and aborts
     * the losing OkHttp Call via Call.cancel() so it never wastes bandwidth.
     */
    private byte[] downloadWithHedging(
        DownloadCheckpointStore.JobRecord record,
        String url,
        JobControl control,
        ExecutorService fetchPool
    ) throws IOException, PausedException, CancelledException {
        return executeWithHedgingCancellable(
            (callSlot) -> fetchBytesWithFallback(record, url, control, null, callSlot),
            fetchPool,
            HEDGE_DELAY_MS,
            250L,
            60,
            () -> checkPauseOrCancel(control)
        );
    }

    static byte[] executeWithHedging(
        Callable<byte[]> fetchTask,
        ExecutorService fetchPool,
        long hedgeDelayMs,
        long pollIntervalMs,
        int maxPollIterations,
        AbortChecker abortCheck
    ) throws IOException, PausedException, CancelledException {
        return executeWithHedgingCancellable(
            (ignored) -> fetchTask.call(),
            fetchPool,
            hedgeDelayMs,
            pollIntervalMs,
            maxPollIterations,
            abortCheck
        );
    }

    static byte[] executeWithHedgingCancellable(
        CancellableFetchTask fetchTask,
        ExecutorService fetchPool,
        long hedgeDelayMs,
        long pollIntervalMs,
        int maxPollIterations,
        AbortChecker abortCheck
    ) throws IOException, PausedException, CancelledException {
        final AtomicReference<Call> primaryCall = new AtomicReference<>(null);
        final AtomicReference<Call> hedgeCall = new AtomicReference<>(null);
        final CountDownLatch firstDone = new CountDownLatch(1);
        final AtomicReference<byte[]> winnerBytes = new AtomicReference<>(null);
        final AtomicReference<Throwable> firstError = new AtomicReference<>(null);
        final AtomicInteger failures = new AtomicInteger(0);
        final AtomicBoolean hedgeLaunched = new AtomicBoolean(false);

        final Future<?> primary = fetchPool.submit(() -> {
            try {
                byte[] res = fetchTask.execute(primaryCall);
                if (winnerBytes.compareAndSet(null, res)) {
                    cancelCallSlot(hedgeCall);
                    firstDone.countDown();
                }
            } catch (Throwable t) {
                firstError.compareAndSet(null, t);
                int failCount = failures.incrementAndGet();
                if (!hedgeLaunched.get() || failCount >= 2) {
                    firstDone.countDown();
                }
            }
        });

        try {
            if (firstDone.await(hedgeDelayMs, TimeUnit.MILLISECONDS)) {
                byte[] ok = winnerBytes.get();
                if (ok != null) return ok;
                rethrowThrowable(firstError.get());
            }

            if (abortCheck != null) abortCheck.check();
            hedgeLaunched.set(true);
            final Future<?> hedge = fetchPool.submit(() -> {
                try {
                    byte[] res = fetchTask.execute(hedgeCall);
                    if (winnerBytes.compareAndSet(null, res)) {
                        cancelCallSlot(primaryCall);
                        primary.cancel(true);
                        firstDone.countDown();
                    }
                } catch (Throwable t) {
                    firstError.compareAndSet(null, t);
                    if (failures.incrementAndGet() >= 2) {
                        firstDone.countDown();
                    }
                }
            });

            long waitSliceMs = Math.max(20L, pollIntervalMs);
            for (int i = 0; i < maxPollIterations; i++) {
                if (abortCheck != null) abortCheck.check();
                if (firstDone.await(waitSliceMs, TimeUnit.MILLISECONDS)) {
                    byte[] ok = winnerBytes.get();
                    if (ok != null) {
                        cancelCallSlot(primaryCall);
                        cancelCallSlot(hedgeCall);
                        primary.cancel(true);
                        hedge.cancel(true);
                        return ok;
                    }
                    if (failures.get() >= 2) {
                        cancelCallSlot(primaryCall);
                        cancelCallSlot(hedgeCall);
                        primary.cancel(true);
                        hedge.cancel(true);
                        rethrowThrowable(firstError.get());
                    }
                }
            }

            cancelCallSlot(hedgeCall);
            hedge.cancel(true);
            firstDone.await();
            byte[] ok = winnerBytes.get();
            if (ok != null) return ok;
            rethrowThrowable(firstError.get());
            throw new IOException("Download failed");
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            cancelCallSlot(primaryCall);
            cancelCallSlot(hedgeCall);
            primary.cancel(true);
            throw new PausedException("Download interrupted");
        }
    }

    private static void cancelCallSlot(AtomicReference<Call> slot) {
        Call call = slot.getAndSet(null);
        if (call != null) {
            try {
                call.cancel();
            } catch (Exception ignored) {
                /* ignore */
            }
        }
    }

    private static void rethrowThrowable(Throwable cause)
        throws IOException, PausedException, CancelledException {
        if (cause instanceof PausedException) throw (PausedException) cause;
        if (cause instanceof CancelledException) throw (CancelledException) cause;
        if (cause instanceof IOException) throw (IOException) cause;
        throw new IOException(cause != null ? cause.getMessage() : "Segment fetch failed", cause);
    }

    private static String extractHost(String url) {
        try {
            String host = URI.create(url).getHost();
            return host != null ? host.toLowerCase(Locale.ROOT) : null;
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Level 1 Transport Failover with per-host FetchMode learning:
     *  1) Direct OkHttp with CDN Referer/Origin/User-Agent headers
     *  2) On 401/403, direct OkHttp with plain headers (no Referer/Origin)
     *  3) Last-resort fallback via `/api/media?u=...`
     */
    private Response executeRequestWithFallback(
        DownloadCheckpointStore.JobRecord record,
        String url,
        JobControl control,
        String rangeHeader
    ) throws IOException, PausedException, CancelledException {
        return executeRequestWithFallback(record, url, control, rangeHeader, null);
    }

    private Response executeRequestWithFallback(
        DownloadCheckpointStore.JobRecord record,
        String url,
        JobControl control,
        String rangeHeader,
        AtomicReference<Call> callSlot
    ) throws IOException, PausedException, CancelledException {
        if (!DownloadUrlValidator.isSafePublicHttpsUrl(url)) {
            throw new IOException("Blocked unsafe download URL.");
        }
        checkPauseOrCancel(control);

        String host = extractHost(url);
        FetchMode preferred = host != null ? hostFetchModeCache.get(host) : null;
        List<FetchMode> order = new ArrayList<>(3);
        if (preferred != null) order.add(preferred);
        for (FetchMode mode : FetchMode.values()) {
            if (!order.contains(mode)) order.add(mode);
        }

        IOException lastError = null;
        int lastStatus = 0;

        for (FetchMode mode : order) {
            checkPauseOrCancel(control);
            try {
                Response res;
                if (mode == FetchMode.CDN) {
                    res = executeSingle(url, CdnHeaderResolver.buildCdnHeaders(url, record.headers), rangeHeader, control, callSlot);
                } else if (mode == FetchMode.PLAIN) {
                    if (preferred != FetchMode.PLAIN && lastStatus != 0 && lastStatus != 401 && lastStatus != 403) {
                        continue;
                    }
                    res = executeSingle(url, CdnHeaderResolver.buildPlainHeaders(), rangeHeader, control, callSlot);
                } else {
                    String relayUrl = CdnHeaderResolver.buildRelayFallbackUrl(record.apiBaseUrl, url);
                    if (relayUrl == null || !DownloadUrlValidator.isSafePublicHttpsUrl(relayUrl)) {
                        continue;
                    }
                    res = executeSingle(relayUrl, CdnHeaderResolver.buildPlainHeaders(), rangeHeader, control, callSlot);
                }
                if (res.isSuccessful()) {
                    if (host != null) {
                        hostFetchModeCache.put(host, mode);
                    }
                    return res;
                }
                lastStatus = res.code();
                res.close();
            } catch (IOException io) {
                lastError = io;
            }
        }

        if (lastStatus > 0) {
            throw new HttpStatusException(lastStatus, "Upstream HTTP " + lastStatus);
        }
        throw lastError != null ? lastError : new IOException("Network request failed.");
    }

    private Response executeSingle(
        String url,
        Map<String, String> headers,
        String rangeHeader,
        JobControl control
    ) throws IOException, PausedException, CancelledException {
        return executeSingle(url, headers, rangeHeader, control, null);
    }

    private Response executeSingle(
        String url,
        Map<String, String> headers,
        String rangeHeader,
        JobControl control,
        AtomicReference<Call> callSlot
    ) throws IOException, PausedException, CancelledException {
        checkPauseOrCancel(control);
        Request.Builder rb = new Request.Builder().url(url).get();
        if (headers != null) {
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                rb.header(entry.getKey(), entry.getValue());
            }
        }
        if (rangeHeader != null && !rangeHeader.isEmpty()) {
            rb.header("Range", rangeHeader);
        }
        Call call = httpClient.newCall(rb.build());
        if (callSlot != null) callSlot.set(call);
        control.inflightCalls.add(call);
        try {
            return call.execute();
        } finally {
            control.inflightCalls.remove(call);
            if (callSlot != null) callSlot.compareAndSet(call, null);
        }
    }

    private byte[] fetchBytesWithFallback(
        DownloadCheckpointStore.JobRecord record,
        String url,
        JobControl control,
        String rangeHeader
    ) throws IOException, PausedException, CancelledException {
        return fetchBytesWithFallback(record, url, control, rangeHeader, null);
    }

    private byte[] fetchBytesWithFallback(
        DownloadCheckpointStore.JobRecord record,
        String url,
        JobControl control,
        String rangeHeader,
        AtomicReference<Call> callSlot
    ) throws IOException, PausedException, CancelledException {
        try (Response res = executeRequestWithFallback(record, url, control, rangeHeader, callSlot)) {
            ResponseBody body = res.body();
            if (body == null) throw new IOException("Empty response body.");
            long contentLen = body.contentLength();
            int initialCapacity = (contentLen > 0 && contentLen <= 8L * 1024L * 1024L)
                ? (int) Math.max(16 * 1024, contentLen)
                : 256 * 1024;
            try (InputStream in = body.byteStream()) {
                ByteArrayOutputStream baos = new ByteArrayOutputStream(initialCapacity);
                byte[] buf = new byte[FETCH_BUFFER_BYTES];
                int n;
                while ((n = in.read(buf)) > 0) {
                    checkPauseOrCancel(control);
                    baos.write(buf, 0, n);
                }
                return baos.toByteArray();
            }
        }
    }

    private byte[] decryptAes128(
        DownloadCheckpointStore.JobRecord record,
        byte[] encrypted,
        String keyUri,
        String ivHex,
        long mediaSequence,
        JobControl control
    ) throws IOException, PausedException, CancelledException {
        byte[] key = aesKeyCache.get(keyUri);
        if (key == null) {
            key = fetchBytesWithFallback(record, keyUri, control, null);
            if (key.length == 16) {
                aesKeyCache.put(keyUri, key);
            }
        }
        if (key.length != 16) {
            throw new IOException("Invalid AES-128 key length.");
        }
        byte[] iv = new byte[16];
        if (ivHex != null && !ivHex.isEmpty()) {
            String padded = ivHex;
            while (padded.length() < 32) padded = "0" + padded;
            for (int i = 0; i < 16; i++) {
                iv[i] = (byte) Integer.parseInt(padded.substring(i * 2, i * 2 + 2), 16);
            }
        } else {
            for (int i = 0; i < 8; i++) {
                iv[15 - i] = (byte) ((mediaSequence >>> (i * 8)) & 0xFF);
            }
        }
        try {
            Cipher cipher = Cipher.getInstance("AES/CBC/PKCS5Padding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
            return cipher.doFinal(encrypted);
        } catch (Exception e) {
            throw new IOException("AES-128 segment decryption failed: " + e.getMessage(), e);
        }
    }

    /** Level 2: Background 403/410 token refresh for the same provider via /api/source?mode=race. */
    private ProbeResult attemptTokenRefresh(DownloadCheckpointStore.JobRecord record, JobControl control) {
        if (record.apiBaseUrl == null || record.apiBaseUrl.isEmpty()) return null;
        try {
            String refreshedPlaylist = querySourceRace(record, record.sourceId, Collections.emptyList(), control);
            if (refreshedPlaylist != null && DownloadUrlValidator.isSafePublicHttpsUrl(refreshedPlaylist)) {
                record.playlistUrl = refreshedPlaylist;
                record.mediaUrl = refreshedPlaylist;
                return probeTarget(record, refreshedPlaylist, control);
            }
        } catch (Exception ignored) {
            /* Fall through to Level 3 failover */
        }
        return null;
    }

    /** Level 3: Promote hot backup first, then query /api/source?mode=race&exclude=... */
    private ProbeResult attemptProviderFailover(DownloadCheckpointStore.JobRecord record, JobControl control) {
        if (record.sourceId != null && !record.sourceId.isEmpty() && !record.failedSourceIds.contains(record.sourceId)) {
            record.failedSourceIds.add(record.sourceId);
        }

        // 1. Try pre-verified hot backup sources passed from JS
        for (DownloadCheckpointStore.BackupSource backup : record.backups) {
            if (backup.sourceId != null && record.failedSourceIds.contains(backup.sourceId)) continue;
            if (!DownloadUrlValidator.isSafePublicHttpsUrl(backup.playlist)) continue;
            try {
                record.sourceId = backup.sourceId;
                record.playlistUrl = backup.playlist;
                record.mediaUrl = backup.playlist;
                return probeTarget(record, backup.playlist, control);
            } catch (Exception ignored) {
                if (backup.sourceId != null && !backup.sourceId.isEmpty()) {
                    record.failedSourceIds.add(backup.sourceId);
                }
            }
        }

        // 2. Query /api/source?mode=race&exclude=<failedSourceIds>
        try {
            String nextPlaylist = querySourceRace(record, null, record.failedSourceIds, control);
            if (nextPlaylist != null && DownloadUrlValidator.isSafePublicHttpsUrl(nextPlaylist)) {
                record.playlistUrl = nextPlaylist;
                record.mediaUrl = nextPlaylist;
                return probeTarget(record, nextPlaylist, control);
            }
        } catch (Exception ignored) {
            /* All backups exhausted */
        }
        return null;
    }

    private String querySourceRace(
        DownloadCheckpointStore.JobRecord record,
        String preferredId,
        List<String> excludeIds,
        JobControl control
    ) throws IOException, PausedException, CancelledException {
        if (record.apiBaseUrl == null || !DownloadUrlValidator.isSafePublicHttpsUrl(record.apiBaseUrl)) {
            return null;
        }
        String base = record.apiBaseUrl.trim();
        while (base.endsWith("/")) base = base.substring(0, base.length() - 1);

        StringBuilder sb = new StringBuilder(base).append("/api/source?mode=race");
        sb.append("&ep=").append(record.ep);
        sb.append("&lang=").append(URLEncoder.encode(record.lang != null ? record.lang : "sub", "UTF-8"));
        if (record.malId > 0) sb.append("&mal=").append(record.malId);
        if (record.aniListId > 0) sb.append("&ani=").append(record.aniListId);
        if (preferredId != null && !preferredId.isEmpty()) {
            sb.append("&pref=").append(URLEncoder.encode(preferredId, "UTF-8"));
        }
        if (excludeIds != null && !excludeIds.isEmpty()) {
            StringBuilder ex = new StringBuilder();
            for (int i = 0; i < excludeIds.size(); i++) {
                if (i > 0) ex.append(',');
                ex.append(excludeIds.get(i));
            }
            sb.append("&exclude=").append(URLEncoder.encode(ex.toString(), "UTF-8"));
        }

        try (Response res = executeSingle(sb.toString(), CdnHeaderResolver.buildPlainHeaders(), null, control)) {
            if (!res.isSuccessful() || res.body() == null) return null;
            JSONObject body = new JSONObject(res.body().string());
            if (!body.optBoolean("ok", false)) return null;
            String playlist = body.optString("playlist", "");
            if (playlist.isEmpty()) return null;
            String newSourceId = body.optString("sourceId", "");
            if (!newSourceId.isEmpty()) record.sourceId = newSourceId;

            JSONArray backupsArr = body.optJSONArray("backups");
            if (backupsArr != null) {
                for (int i = 0; i < backupsArr.length(); i++) {
                    JSONObject b = backupsArr.optJSONObject(i);
                    if (b != null) {
                        String bUrl = b.optString("playlist", "");
                        if (!bUrl.isEmpty()) {
                            record.backups.add(new DownloadCheckpointStore.BackupSource(
                                b.optString("sourceId", ""),
                                b.optString("label", ""),
                                bUrl
                            ));
                        }
                    }
                }
            }
            return playlist;
        } catch (Exception e) {
            if (e instanceof PausedException) throw (PausedException) e;
            if (e instanceof CancelledException) throw (CancelledException) e;
            return null;
        }
    }

    private void registerNetworkCallback() {
        if (networkCallbackRegistered) return;
        ConnectivityManager cm = (ConnectivityManager) appContext.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return;
        try {
            // minSdkVersion is 24, so registerDefaultNetworkCallback is always available (API 24+)
            cm.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(@NonNull Network network) {
                    networkAvailable = true;
                    autoResumeNetworkPausedJobs();
                }

                @Override
                public void onCapabilitiesChanged(@NonNull Network network, @NonNull NetworkCapabilities caps) {
                    boolean hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
                    if (hasInternet && !networkAvailable) {
                        networkAvailable = true;
                        autoResumeNetworkPausedJobs();
                    }
                }

                @Override
                public void onLost(@NonNull Network network) {
                    networkAvailable = hasActiveInternet(cm);
                    if (!networkAvailable) {
                        autoPauseRunningJobsForNetwork();
                    }
                }
            });
            networkCallbackRegistered = true;
        } catch (Exception ignored) {
            /* Ignore in restricted environments */
        }
    }

    private static boolean hasActiveInternet(ConnectivityManager cm) {
        try {
            Network active = cm.getActiveNetwork();
            if (active == null) return false;
            NetworkCapabilities caps = cm.getNetworkCapabilities(active);
            return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        } catch (Exception e) {
            return true;
        }
    }

    private void autoPauseRunningJobsForNetwork() {
        for (DownloadCheckpointStore.JobRecord rec : jobs.values()) {
            if (isRunningStage(rec.stage)) {
                pauseDownload(rec.jobId, "Waiting for connection…");
            }
        }
    }

    static boolean shouldAutoResume(DownloadCheckpointStore.JobRecord rec) {
        return rec != null
            && "paused".equals(rec.stage)
            && ("Waiting for connection…".equals(rec.pauseReason) || "Resuming…".equals(rec.pauseReason));
    }

    private void autoResumeNetworkPausedJobs() {
        for (DownloadCheckpointStore.JobRecord rec : jobs.values()) {
            if (shouldAutoResume(rec)) {
                resumeDownload(rec.jobId);
            }
        }
    }

    private void restorePersistedJobs() {
        for (DownloadCheckpointStore.JobRecord rec : checkpointStore.listAll()) {
            if ("completed".equals(rec.stage) || "cancelled".equals(rec.stage)) {
                checkpointStore.delete(rec.jobId);
                continue;
            }
            if (isRunningStage(rec.stage)) {
                // Process died mid-download; mark paused so WorkManager or reopen can resume cleanly
                rec.stage = "paused";
                rec.pauseReason = "Resuming…";
                checkpointStore.save(rec);
            }
            jobs.put(rec.jobId, rec);
        }
    }

    private void emitEvent(String type, DownloadCheckpointStore.JobRecord record, boolean force) {
        long now = System.currentTimeMillis();
        if (!force && "progress".equals(type)) {
            Long last = lastEventEmitMs.get(record.jobId);
            if (last != null && now - last < PROGRESS_THROTTLE_MS) {
                return;
            }
        }
        lastEventEmitMs.put(record.jobId, now);

        for (EventListener listener : listeners) {
            try {
                listener.onDownloadEvent(type, record);
            } catch (Exception ignored) {
                /* ignore listener errors */
            }
        }

        if (force || now - lastNotifEmitMs.getOrDefault(record.jobId, 0L) >= NOTIFICATION_THROTTLE_MS) {
            lastNotifEmitMs.put(record.jobId, now);
            if (isRunningStage(record.stage)) {
                JobControl control = controls.get(record.jobId);
                if (control == null || control.allowForegroundService.get()) {
                    ZenkaiDownloadService.ensureRunning(appContext);
                }
            } else if ("paused".equals(record.stage) && getPrimaryRunningJob() == null) {
                ZenkaiDownloadService.postPausedNotification(appContext, record);
                ZenkaiDownloadService.notifyStopIfIdle(appContext);
            }
        }
    }

    private static void updateMetrics(
        DownloadCheckpointStore.JobRecord record,
        long sessionBytes,
        long startWallMs,
        int done,
        int total
    ) {
        if (total > 0) {
            record.percent = Math.min(99, Math.max(0, (done * 100) / total));
        }
        double elapsedSec = (System.currentTimeMillis() - startWallMs) / 1000.0;
        if (elapsedSec >= 0.5 && sessionBytes > 0) {
            record.speedBytesPerSec = sessionBytes / elapsedSec;
            if (record.percent > 0 && record.percent < 100) {
                record.etaSeconds = elapsedSec * (100.0 - record.percent) / record.percent;
            }
        }
    }

    static int concurrencyForSpeedMode(String speedMode) {
        if ("turbo".equalsIgnoreCase(speedMode)) return 16;
        if ("saver".equalsIgnoreCase(speedMode)) return 4;
        return 10;
    }

    static int rangeConcurrencyForSpeedMode(String speedMode) {
        if ("turbo".equalsIgnoreCase(speedMode)) return 8;
        if ("saver".equalsIgnoreCase(speedMode)) return 3;
        return 6;
    }

    public static boolean isRunningStage(String stage) {
        return "resolving".equals(stage)
            || "preparing".equals(stage)
            || "downloading".equals(stage)
            || "saving".equals(stage);
    }

    public static boolean isTerminalStage(String stage) {
        return "completed".equals(stage)
            || "paused".equals(stage)
            || "cancelled".equals(stage)
            || "failed".equals(stage);
    }

    private static void checkPauseOrCancel(JobControl control) throws PausedException, CancelledException {
        if (control.cancelled.get()) throw new CancelledException();
        if (control.paused.get()) throw new PausedException("Paused");
    }

    private File jobWorkDir(String jobId) {
        return new File(workRootDir, "job_" + jobId.replaceAll("[^a-zA-Z0-9._-]", "_"));
    }

    private void cleanupJobDir(String jobId) {
        deleteRecursively(jobWorkDir(jobId));
    }

    private static void deleteRecursively(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursively(child);
                }
            }
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    private static ThreadFactory backgroundThreadFactory(final String prefix) {
        final AtomicInteger counter = new AtomicInteger(1);
        return runnable -> {
            Thread thread = new Thread(() -> {
                try {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND);
                } catch (Throwable ignored) {
                    /* ignore in non-Android JVM unit test environments */
                }
                runnable.run();
            }, prefix + "-" + counter.getAndIncrement());
            thread.setDaemon(true);
            return thread;
        };
    }

    private static String firstNonEmpty(String... values) {
        for (String v : values) {
            if (v != null && !v.trim().isEmpty()) return v.trim();
        }
        return "";
    }

    static final class PausedException extends Exception {
        PausedException(String msg) { super(msg); }
    }

    static final class CancelledException extends Exception {}

    private static final class HttpStatusException extends IOException {
        final int statusCode;
        HttpStatusException(int statusCode, String msg) {
            super(msg);
            this.statusCode = statusCode;
        }
    }
}
