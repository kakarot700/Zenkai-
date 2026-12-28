package app.otaku.anime;

import android.app.ForegroundServiceStartNotAllowedException;
import android.app.Notification;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.ForegroundInfo;
import androidx.work.ListenableWorker;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.WorkerParameters;

import com.google.common.util.concurrent.ListenableFuture;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import app.otaku.anime.download.DownloadCheckpointStore;
import app.otaku.anime.download.DownloadUrlValidator;
import app.otaku.anime.download.NativeDownloadEngine;
import app.otaku.anime.download.ZenkaiDownloadService;

/**
 * Android WorkManager worker for Smart Commute Auto-Sync.
 *
 * Runs periodically (default every 6h) or on demand when the device is on
 * unmetered Wi-Fi and battery is not low, automatically queueing the next
 * 2-3 unwatched episodes into {@link NativeDownloadEngine} for offline
 * commute playback.
 *
 * Strictly compatible with minSdk 24+ (zero NewApi lint issues).
 */
public class CommuteSyncWorker extends ListenableWorker {

    public static final String UNIQUE_PERIODIC_WORK = "zenkai_commute_periodic_sync";
    public static final String UNIQUE_ONETIME_WORK = "zenkai_commute_onetime_sync";
    public static final String KEY_MANUAL_TRIGGER = "manualTrigger";

    public static final int MIN_EPISODES = 1;
    public static final int DEFAULT_MAX_EPISODES = 3;
    public static final int MAX_EPISODES_LIMIT = 3;
    public static final int MIN_INTERVAL_HOURS = 1;
    public static final int DEFAULT_INTERVAL_HOURS = 6;
    public static final int MAX_INTERVAL_HOURS = 24;
    public static final int DEFAULT_MAX_HEIGHT = 720;
    public static final int MAX_QUEUE_SIZE = 50;
    private static final int MAX_RETRY_ATTEMPTS = 3;
    private static final int COMMUTE_FOREGROUND_NOTIFICATION_ID = 41002;

    private static final AtomicInteger THREAD_COUNTER = new AtomicInteger(1);
    private static final ExecutorService WORKER_EXECUTOR = Executors.newCachedThreadPool(runnable -> {
        Thread t = new Thread(runnable, "ZenkaiCommuteWorker-" + THREAD_COUNTER.getAndIncrement());
        t.setDaemon(true);
        return t;
    });

    interface SyncEnvironment {
        CommuteConfig loadConfig();
        boolean hasEnoughStorage();
        List<CommuteEpisodeItem> loadQueue();
        void saveQueue(List<CommuteEpisodeItem> queue);
        void recordRunResult(long runAtMs, int syncedCount, @Nullable String error);
        List<DownloadCheckpointStore.JobRecord> listEngineJobs();
        @Nullable
        DownloadCheckpointStore.JobRecord getJobRecord(String jobId);
        DownloadCheckpointStore.JobRecord startDownloadInWorker(DownloadCheckpointStore.JobRecord record)
            throws IOException;
        boolean resumeDownloadInWorker(String jobId);
        boolean pauseDownload(String jobId, String reason);
        @NonNull
        CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> awaitBatchCompletion(
            Collection<String> jobIds
        );
        @Nullable
        ListenableFuture<Void> promoteForeground(int episodeCount);
    }

    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private final List<String> inFlightJobIds = new CopyOnWriteArrayList<>();
    private volatile SyncEnvironment activeEnv;
    private volatile NativeDownloadEngine.SettableListenableFuture<Result> activeResultFuture;

    private static final String PREFS_NAME = "zenkai_commute_sync_prefs";
    private static final String PREF_CONFIG = "config_json";
    private static final String PREF_QUEUE = "queue_json";
    private static final String PREF_LAST_RUN_AT = "last_run_at";
    private static final String PREF_LAST_SYNCED_COUNT = "last_synced_count";
    private static final String PREF_LAST_ERROR = "last_error";

    public CommuteSyncWorker(@NonNull Context context, @NonNull WorkerParameters workerParams) {
        super(context, workerParams);
    }

    /**
     * Configuration for Smart Commute Auto-Sync constraints and limits.
     */
    public static final class CommuteConfig {
        public boolean enabled = false;
        public int maxEpisodes = DEFAULT_MAX_EPISODES;
        public int intervalHours = DEFAULT_INTERVAL_HOURS;
        public boolean wifiOnly = true;
        public boolean requiresBatteryNotLow = true;
        public boolean requiresCharging = false;
        public int maxHeight = DEFAULT_MAX_HEIGHT;

        public CommuteConfig() {}

        public void normalize() {
            this.maxEpisodes = clampMaxEpisodes(this.maxEpisodes);
            this.intervalHours = clampIntervalHours(this.intervalHours);
            if (this.maxHeight <= 0) {
                this.maxHeight = DEFAULT_MAX_HEIGHT;
            } else if (this.maxHeight > 2160) {
                this.maxHeight = 2160;
            }
        }

        public JSONObject toJson() {
            normalize();
            JSONObject obj = new JSONObject();
            try {
                obj.put("enabled", enabled);
                obj.put("maxEpisodes", maxEpisodes);
                obj.put("intervalHours", intervalHours);
                obj.put("wifiOnly", wifiOnly);
                obj.put("requiresBatteryNotLow", requiresBatteryNotLow);
                obj.put("requiresCharging", requiresCharging);
                obj.put("maxHeight", maxHeight);
            } catch (Exception ignored) {
                /* ignore */
            }
            return obj;
        }

        public static CommuteConfig fromJson(@Nullable JSONObject obj) {
            CommuteConfig cfg = new CommuteConfig();
            if (obj == null) return cfg;
            cfg.enabled = obj.optBoolean("enabled", false);
            cfg.maxEpisodes = obj.optInt("maxEpisodes", DEFAULT_MAX_EPISODES);
            cfg.intervalHours = obj.optInt("intervalHours", DEFAULT_INTERVAL_HOURS);
            cfg.wifiOnly = obj.optBoolean("wifiOnly", true);
            cfg.requiresBatteryNotLow = obj.optBoolean("requiresBatteryNotLow", true);
            cfg.requiresCharging = obj.optBoolean("requiresCharging", false);
            cfg.maxHeight = obj.optInt("maxHeight", DEFAULT_MAX_HEIGHT);
            cfg.normalize();
            return cfg;
        }
    }

    /**
     * A queued upcoming episode eligible for Smart Commute Auto-Sync.
     */
    public static final class CommuteEpisodeItem {
        public String jobId;
        public String animeId;
        public String title;
        public int ep;
        public String lang = "sub";
        public String routePath;
        public String filename;
        public String mediaUrl;
        public String playlistUrl;
        public String sourceId;
        public int maxHeight = DEFAULT_MAX_HEIGHT;
        public String subtitleUrl;
        public String apiBaseUrl;
        public int malId;
        public int aniListId;
        public boolean watched = false;
        public String status = "queued"; // queued, syncing, synced, failed
        public String lastError;
        public long addedAt;
        public long updatedAt;
        public final List<DownloadCheckpointStore.BackupSource> backups = new ArrayList<>();

        public String resolveJobId() {
            if (jobId != null && !jobId.trim().isEmpty()) {
                return jobId.trim();
            }
            String safeAnime = (animeId != null && !animeId.trim().isEmpty())
                ? animeId.trim().replaceAll("[^a-zA-Z0-9._-]", "_")
                : (aniListId > 0 ? String.valueOf(aniListId) : (malId > 0 ? "mal_" + malId : "show"));
            String safeLang = (lang != null && "dub".equalsIgnoreCase(lang.trim())) ? "dub" : "sub";
            return String.format(Locale.ROOT, "commute-%s-ep%d-%s", safeAnime, Math.max(1, ep), safeLang);
        }

        @Nullable
        public String resolvePrimaryUrl() {
            if (DownloadUrlValidator.isSafePublicHttpsUrl(mediaUrl)) {
                return mediaUrl.trim();
            }
            if (DownloadUrlValidator.isSafePublicHttpsUrl(playlistUrl)) {
                return playlistUrl.trim();
            }
            return null;
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("jobId", resolveJobId());
                obj.put("animeId", animeId != null ? animeId : "");
                obj.put("title", title != null ? title : "");
                obj.put("ep", ep);
                obj.put("lang", lang != null ? lang : "sub");
                obj.put("routePath", routePath != null ? routePath : JSONObject.NULL);
                obj.put("filename", filename != null ? filename : defaultFilename());
                obj.put("mediaUrl", mediaUrl != null ? mediaUrl : JSONObject.NULL);
                obj.put("playlistUrl", playlistUrl != null ? playlistUrl : JSONObject.NULL);
                obj.put("sourceId", sourceId != null ? sourceId : JSONObject.NULL);
                obj.put("maxHeight", maxHeight > 0 ? maxHeight : DEFAULT_MAX_HEIGHT);
                obj.put("subtitleUrl", subtitleUrl != null ? subtitleUrl : JSONObject.NULL);
                obj.put("apiBaseUrl", apiBaseUrl != null ? apiBaseUrl : JSONObject.NULL);
                obj.put("malId", malId);
                obj.put("aniListId", aniListId);
                obj.put("watched", watched);
                obj.put("status", status != null ? status : "queued");
                obj.put("lastError", lastError != null ? lastError : JSONObject.NULL);
                obj.put("addedAt", addedAt);
                obj.put("updatedAt", updatedAt);

                JSONArray backupsArr = new JSONArray();
                for (DownloadCheckpointStore.BackupSource b : backups) {
                    JSONObject bObj = new JSONObject();
                    bObj.put("sourceId", b.sourceId);
                    bObj.put("label", b.label);
                    bObj.put("playlist", b.playlist);
                    backupsArr.put(bObj);
                }
                obj.put("backups", backupsArr);
            } catch (Exception ignored) {
                /* ignore */
            }
            return obj;
        }

        public static CommuteEpisodeItem fromJson(@Nullable JSONObject obj) {
            CommuteEpisodeItem item = new CommuteEpisodeItem();
            if (obj == null) return item;
            item.jobId = obj.isNull("jobId") ? null : obj.optString("jobId", null);
            item.animeId = obj.optString("animeId", "");
            item.title = obj.optString("title", "Zenkai Episode");
            item.ep = Math.max(1, obj.optInt("ep", 1));
            String rawLang = obj.optString("lang", "sub");
            item.lang = "dub".equalsIgnoreCase(rawLang) ? "dub" : "sub";
            item.routePath = obj.isNull("routePath") ? null : obj.optString("routePath", null);
            item.filename = obj.isNull("filename") ? null : obj.optString("filename", null);
            item.mediaUrl = obj.isNull("mediaUrl") ? null : obj.optString("mediaUrl", null);
            item.playlistUrl = obj.isNull("playlistUrl") ? null : obj.optString("playlistUrl", null);
            item.sourceId = obj.isNull("sourceId") ? null : obj.optString("sourceId", null);
            item.maxHeight = obj.optInt("maxHeight", DEFAULT_MAX_HEIGHT);
            item.subtitleUrl = obj.isNull("subtitleUrl") ? null : obj.optString("subtitleUrl", null);
            item.apiBaseUrl = obj.isNull("apiBaseUrl") ? null : obj.optString("apiBaseUrl", null);
            item.malId = obj.optInt("malId", 0);
            item.aniListId = obj.optInt("aniListId", 0);
            item.watched = obj.optBoolean("watched", false);
            item.status = obj.optString("status", "queued");
            item.lastError = obj.isNull("lastError") ? null : obj.optString("lastError", null);
            long now = System.currentTimeMillis();
            item.addedAt = obj.optLong("addedAt", now);
            item.updatedAt = obj.optLong("updatedAt", now);
            item.jobId = item.resolveJobId();
            if (item.filename == null || item.filename.trim().isEmpty()) {
                item.filename = item.defaultFilename();
            }

            JSONArray backupsArr = obj.optJSONArray("backups");
            if (backupsArr != null) {
                for (int i = 0; i < backupsArr.length(); i++) {
                    JSONObject b = backupsArr.optJSONObject(i);
                    if (b != null) {
                        String playlist = b.optString("playlist", "");
                        if (DownloadUrlValidator.isSafePublicHttpsUrl(playlist)) {
                            item.backups.add(
                                new DownloadCheckpointStore.BackupSource(
                                    b.optString("sourceId", ""),
                                    b.optString("label", ""),
                                    playlist.trim()
                                )
                            );
                        }
                    }
                }
            }
            return item;
        }

        private String defaultFilename() {
            String base = (title != null && !title.trim().isEmpty()) ? title.trim() : "zenkai-episode";
            String candidate = base + " - Episode " + Math.max(1, ep) + ".mp4";
            return DownloadUrlValidator.sanitizeFilename(candidate, "zenkai-episode.mp4");
        }
    }

    /**
     * Snapshot of persisted commute sync status returned by plugin queries.
     */
    public static final class SyncStatusSnapshot {
        public final CommuteConfig config;
        public final List<CommuteEpisodeItem> queue;
        public final long lastRunAt;
        public final int lastSyncedCount;
        @Nullable
        public final String lastError;

        public SyncStatusSnapshot(
            CommuteConfig config,
            List<CommuteEpisodeItem> queue,
            long lastRunAt,
            int lastSyncedCount,
            @Nullable String lastError
        ) {
            this.config = config;
            this.queue = queue;
            this.lastRunAt = lastRunAt;
            this.lastSyncedCount = lastSyncedCount;
            this.lastError = lastError;
        }
    }

    /**
     * SharedPreferences-backed persistence for commute sync config and queue.
     */
    public static final class QueueStore {
        private final SharedPreferences prefs;

        public QueueStore(@NonNull Context context) {
            this.prefs = context.getApplicationContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        }

        public synchronized CommuteConfig loadConfig() {
            String raw = prefs.getString(PREF_CONFIG, null);
            if (raw == null || raw.trim().isEmpty()) {
                return new CommuteConfig();
            }
            try {
                return CommuteConfig.fromJson(new JSONObject(raw));
            } catch (Exception e) {
                return new CommuteConfig();
            }
        }

        public synchronized void saveConfig(@NonNull CommuteConfig config) {
            config.normalize();
            prefs.edit().putString(PREF_CONFIG, config.toJson().toString()).apply();
        }

        public synchronized List<CommuteEpisodeItem> loadQueue() {
            String raw = prefs.getString(PREF_QUEUE, null);
            return deserializeQueueJson(raw);
        }

        public synchronized void saveQueue(@NonNull List<CommuteEpisodeItem> items) {
            List<CommuteEpisodeItem> bounded = items.size() > MAX_QUEUE_SIZE
                ? new ArrayList<>(items.subList(0, MAX_QUEUE_SIZE))
                : items;
            prefs.edit().putString(PREF_QUEUE, serializeQueueJson(bounded)).apply();
        }

        public synchronized void clearQueue() {
            prefs.edit().remove(PREF_QUEUE).apply();
        }

        public synchronized void recordRunResult(long runAtMs, int syncedCount, @Nullable String error) {
            SharedPreferences.Editor editor = prefs.edit()
                .putLong(PREF_LAST_RUN_AT, runAtMs)
                .putInt(PREF_LAST_SYNCED_COUNT, Math.max(0, syncedCount));
            if (error != null && !error.trim().isEmpty()) {
                editor.putString(PREF_LAST_ERROR, error.trim());
            } else {
                editor.remove(PREF_LAST_ERROR);
            }
            editor.apply();
        }

        public synchronized SyncStatusSnapshot loadStatus() {
            return new SyncStatusSnapshot(
                loadConfig(),
                loadQueue(),
                prefs.getLong(PREF_LAST_RUN_AT, 0L),
                prefs.getInt(PREF_LAST_SYNCED_COUNT, 0),
                prefs.getString(PREF_LAST_ERROR, null)
            );
        }
    }

    // ─────────────────────────────────────────────────────────────
    //  Pure Static Helpers (JUnit-testable without Android Context)
    // ─────────────────────────────────────────────────────────────

    public static int clampMaxEpisodes(int requested) {
        if (requested < MIN_EPISODES) return MIN_EPISODES;
        if (requested > MAX_EPISODES_LIMIT) return MAX_EPISODES_LIMIT;
        return requested;
    }

    public static int clampIntervalHours(int requested) {
        if (requested < MIN_INTERVAL_HOURS) return MIN_INTERVAL_HOURS;
        if (requested > MAX_INTERVAL_HOURS) return MAX_INTERVAL_HOURS;
        return requested;
    }

    public static String serializeQueueJson(@Nullable List<CommuteEpisodeItem> items) {
        JSONArray arr = new JSONArray();
        if (items != null) {
            for (CommuteEpisodeItem item : items) {
                if (item != null) {
                    arr.put(item.toJson());
                }
            }
        }
        return arr.toString();
    }

    public static List<CommuteEpisodeItem> deserializeQueueJson(@Nullable String rawJson) {
        List<CommuteEpisodeItem> out = new ArrayList<>();
        if (rawJson == null || rawJson.trim().isEmpty()) {
            return out;
        }
        try {
            JSONArray arr = new JSONArray(rawJson);
            Set<String> seen = new HashSet<>();
            for (int i = 0; i < arr.length() && out.size() < MAX_QUEUE_SIZE; i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null) continue;
                CommuteEpisodeItem item = CommuteEpisodeItem.fromJson(obj);
                String id = item.resolveJobId();
                if (seen.add(id)) {
                    out.add(item);
                }
            }
        } catch (Exception ignored) {
            /* ignore malformed queue JSON */
        }
        return out;
    }

    /**
     * Merges incoming episodes into an existing queue, deduplicating by resolved jobId
     * while preserving order and capping total queue length at {@link #MAX_QUEUE_SIZE}.
     */
    public static List<CommuteEpisodeItem> mergeQueue(
        @Nullable List<CommuteEpisodeItem> existing,
        @Nullable List<CommuteEpisodeItem> incoming,
        boolean replace
    ) {
        List<CommuteEpisodeItem> result = new ArrayList<>();
        Set<String> seen = new HashSet<>();

        if (!replace && existing != null) {
            for (CommuteEpisodeItem item : existing) {
                if (item == null) continue;
                String id = item.resolveJobId();
                if (seen.add(id) && result.size() < MAX_QUEUE_SIZE) {
                    result.add(item);
                }
            }
        }

        if (incoming != null) {
            for (CommuteEpisodeItem item : incoming) {
                if (item == null) continue;
                String id = item.resolveJobId();
                if (seen.contains(id)) {
                    for (int i = 0; i < result.size(); i++) {
                        if (id.equals(result.get(i).resolveJobId())) {
                            result.set(i, item);
                            break;
                        }
                    }
                } else if (result.size() < MAX_QUEUE_SIZE) {
                    seen.add(id);
                    result.add(item);
                }
            }
        }
        return result;
    }

    /**
     * Selects the next 1..3 unwatched, unsynced episodes that have a valid public
     * HTTPS media/playlist URL and are not already completed in the download engine.
     */
    public static List<CommuteEpisodeItem> selectNextEpisodesToSync(
        @Nullable List<CommuteEpisodeItem> queue,
        int maxEpisodes,
        @Nullable Set<String> completedJobIds
    ) {
        List<CommuteEpisodeItem> selected = new ArrayList<>();
        if (queue == null || queue.isEmpty()) return selected;

        int limit = clampMaxEpisodes(maxEpisodes);
        Set<String> pickedIds = new HashSet<>();

        for (CommuteEpisodeItem item : queue) {
            if (selected.size() >= limit) break;
            if (item == null) continue;
            if (item.watched) continue;
            if ("synced".equals(item.status)) continue;

            String id = item.resolveJobId();
            if (completedJobIds != null && completedJobIds.contains(id)) continue;
            if (!pickedIds.add(id)) continue;

            if (item.resolvePrimaryUrl() == null) continue;
            selected.add(item);
        }
        return selected;
    }

    /**
     * Converts a {@link CommuteEpisodeItem} into a {@link DownloadCheckpointStore.JobRecord}
     * ready for {@link NativeDownloadEngine#startDownload}.
     */
    @Nullable
    public static DownloadCheckpointStore.JobRecord toJobRecord(
        @Nullable CommuteEpisodeItem item,
        @Nullable CommuteConfig config
    ) {
        if (item == null) return null;
        String primaryUrl = item.resolvePrimaryUrl();
        if (primaryUrl == null) return null;

        DownloadCheckpointStore.JobRecord rec = new DownloadCheckpointStore.JobRecord();
        rec.jobId = item.resolveJobId();
        rec.title = (item.title != null && !item.title.trim().isEmpty())
            ? item.title.trim()
            : "Zenkai Episode";
        rec.ep = Math.max(1, item.ep);
        rec.lang = "dub".equalsIgnoreCase(item.lang) ? "dub" : "sub";
        rec.routePath = item.routePath;
        rec.filename = DownloadUrlValidator.sanitizeFilename(
            item.filename,
            "zenkai-episode-" + rec.ep + ".mp4"
        );
        rec.mimeType = "video/mp4";
        rec.activeUrl = primaryUrl;
        rec.mediaUrl = DownloadUrlValidator.isSafePublicHttpsUrl(item.mediaUrl)
            ? item.mediaUrl.trim()
            : null;
        rec.playlistUrl = DownloadUrlValidator.isSafePublicHttpsUrl(item.playlistUrl)
            ? item.playlistUrl.trim()
            : null;
        rec.sourceId = item.sourceId;
        rec.quality = 0;
        int defaultHeight = config != null ? config.maxHeight : DEFAULT_MAX_HEIGHT;
        rec.maxHeight = item.maxHeight > 0 ? item.maxHeight : defaultHeight;
        rec.clipStartSec = -1.0;
        rec.clipEndSec = -1.0;
        rec.subtitleUrl = DownloadUrlValidator.isSafePublicHttpsUrl(item.subtitleUrl)
            ? item.subtitleUrl.trim()
            : null;
        rec.speedMode = "saver";
        rec.apiBaseUrl = DownloadUrlValidator.isSafePublicHttpsUrl(item.apiBaseUrl)
            ? item.apiBaseUrl.trim()
            : null;
        rec.malId = Math.max(0, item.malId);
        rec.aniListId = Math.max(0, item.aniListId);
        rec.backups.addAll(item.backups);
        return rec;
    }

    /**
     * Builds WorkManager {@link Constraints} enforcing unmetered Wi-Fi and
     * battery-not-low by default.
     */
    public static Constraints buildConstraints(@Nullable CommuteConfig config, boolean bypassConstraints) {
        Constraints.Builder builder = new Constraints.Builder();
        if (bypassConstraints) {
            builder.setRequiredNetworkType(NetworkType.CONNECTED);
            return builder.build();
        }
        CommuteConfig effective = config != null ? config : new CommuteConfig();
        builder.setRequiredNetworkType(
            effective.wifiOnly ? NetworkType.UNMETERED : NetworkType.CONNECTED
        );
        builder.setRequiresBatteryNotLow(effective.requiresBatteryNotLow);
        if (effective.requiresCharging) {
            builder.setRequiresCharging(true);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // Storage-not-low constraint is supported natively from API 26+; WorkManager
            // also supports it via broadcast fallback on API 24-25.
            builder.setRequiresStorageNotLow(true);
        }
        return builder.build();
    }

    // ─────────────────────────────────────────────────────────────
    //  WorkManager Scheduling Controls
    // ─────────────────────────────────────────────────────────────

    public static void schedulePeriodic(@NonNull Context context, @NonNull CommuteConfig config) {
        config.normalize();
        if (!config.enabled) {
            cancelAll(context);
            return;
        }
        try {
            Constraints constraints = buildConstraints(config, false);
            PeriodicWorkRequest request = new PeriodicWorkRequest.Builder(
                CommuteSyncWorker.class,
                config.intervalHours,
                TimeUnit.HOURS
            )
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.MINUTES)
                .build();

            WorkManager.getInstance(context.getApplicationContext())
                .enqueueUniquePeriodicWork(
                    UNIQUE_PERIODIC_WORK,
                    ExistingPeriodicWorkPolicy.UPDATE,
                    request
                );
        } catch (Exception ignored) {
            /* WorkManager unavailable in isolated test environments */
        }
    }

    public static void triggerNow(
        @NonNull Context context,
        @NonNull CommuteConfig config,
        boolean bypassConstraints
    ) {
        try {
            Constraints constraints = buildConstraints(config, bypassConstraints);
            Data input = new Data.Builder()
                .putBoolean(KEY_MANUAL_TRIGGER, true)
                .build();
            OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(CommuteSyncWorker.class)
                .setConstraints(constraints)
                .setInputData(input)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.MINUTES)
                .build();

            WorkManager.getInstance(context.getApplicationContext())
                .enqueueUniqueWork(UNIQUE_ONETIME_WORK, ExistingWorkPolicy.REPLACE, request);
        } catch (Exception ignored) {
            /* WorkManager unavailable in isolated test environments */
        }
    }

    public static void cancelAll(@NonNull Context context) {
        try {
            WorkManager wm = WorkManager.getInstance(context.getApplicationContext());
            wm.cancelUniqueWork(UNIQUE_PERIODIC_WORK);
            wm.cancelUniqueWork(UNIQUE_ONETIME_WORK);
        } catch (Exception ignored) {
            /* ignore */
        }
    }

    // ─────────────────────────────────────────────────────────────
    //  Worker Execution
    // ─────────────────────────────────────────────────────────────

    @NonNull
    @Override
    public ListenableFuture<Result> startWork() {
        final Context appContext = getApplicationContext();
        final boolean manualTrigger = getInputData().getBoolean(KEY_MANUAL_TRIGGER, false);
        final int runAttemptCount = getRunAttemptCount();
        final NativeDownloadEngine.SettableListenableFuture<Result> resultFuture =
            new NativeDownloadEngine.SettableListenableFuture<>();
        this.activeResultFuture = resultFuture;

        final QueueStore store = new QueueStore(appContext);
        final NativeDownloadEngine engine = NativeDownloadEngine.getInstance(appContext);
        final SyncEnvironment env = new SyncEnvironment() {
            @Override
            public CommuteConfig loadConfig() {
                return store.loadConfig();
            }

            @Override
            public boolean hasEnoughStorage() {
                return DownloadUrlValidator.hasEnoughStorage(
                    appContext,
                    DownloadUrlValidator.MIN_FREE_STORAGE_BYTES
                );
            }

            @Override
            public List<CommuteEpisodeItem> loadQueue() {
                return store.loadQueue();
            }

            @Override
            public void saveQueue(List<CommuteEpisodeItem> queue) {
                store.saveQueue(queue);
            }

            @Override
            public void recordRunResult(long runAtMs, int syncedCount, @Nullable String error) {
                store.recordRunResult(runAtMs, syncedCount, error);
            }

            @Override
            public List<DownloadCheckpointStore.JobRecord> listEngineJobs() {
                return engine.listJobs();
            }

            @Nullable
            @Override
            public DownloadCheckpointStore.JobRecord getJobRecord(String jobId) {
                return engine.getJobRecord(jobId);
            }

            @Override
            public DownloadCheckpointStore.JobRecord startDownloadInWorker(
                DownloadCheckpointStore.JobRecord record
            ) throws IOException {
                return engine.startDownloadInWorker(record);
            }

            @Override
            public boolean resumeDownloadInWorker(String jobId) {
                return engine.resumeDownloadInWorker(jobId);
            }

            @Override
            public boolean pauseDownload(String jobId, String reason) {
                return engine.pauseDownload(jobId, reason);
            }

            @NonNull
            @Override
            public CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> awaitBatchCompletion(
                Collection<String> jobIds
            ) {
                return engine.awaitBatchCompletion(jobIds);
            }

            @Nullable
            @Override
            public ListenableFuture<Void> promoteForeground(int episodeCount) {
                String text = episodeCount == 1
                    ? "Downloading 1 commute episode…"
                    : "Downloading " + episodeCount + " commute episodes…";
                Notification notification = ZenkaiDownloadService.buildWorkerNotification(
                    appContext,
                    "Commute Auto-Sync",
                    text
                );
                ForegroundInfo info = ZenkaiDownloadService.createDataSyncForegroundInfo(
                    COMMUTE_FOREGROUND_NOTIFICATION_ID,
                    notification
                );
                return setForegroundAsync(info);
            }
        };
        this.activeEnv = env;

        WORKER_EXECUTOR.execute(() ->
            executeCommuteSync(
                env,
                manualTrigger,
                runAttemptCount,
                stopped,
                inFlightJobIds,
                resultFuture,
                WORKER_EXECUTOR
            )
        );
        return resultFuture;
    }

    @Override
    public void onStopped() {
        super.onStopped();
        handleSyncStopped(activeEnv, stopped, inFlightJobIds, activeResultFuture);
    }

    static void executeCommuteSync(
        @NonNull SyncEnvironment env,
        boolean manualTrigger,
        int runAttemptCount,
        @NonNull AtomicBoolean stoppedFlag,
        @NonNull List<String> inFlightIds,
        @NonNull NativeDownloadEngine.SettableListenableFuture<Result> resultFuture,
        @NonNull Executor callbackExecutor
    ) {
        try {
            if (stoppedFlag.get()) {
                resultFuture.set(Result.retry());
                return;
            }

            CommuteConfig config = env.loadConfig();
            if (!config.enabled && !manualTrigger) {
                resultFuture.set(Result.success());
                return;
            }

            if (!env.hasEnoughStorage()) {
                env.recordRunResult(
                    System.currentTimeMillis(),
                    0,
                    "Insufficient free storage for commute auto-sync."
                );
                resultFuture.set(Result.success());
                return;
            }

            List<CommuteEpisodeItem> queue = env.loadQueue();
            if (queue.isEmpty()) {
                env.recordRunResult(System.currentTimeMillis(), 0, null);
                resultFuture.set(Result.success());
                return;
            }

            Set<String> completedJobIds = new HashSet<>();
            for (DownloadCheckpointStore.JobRecord existingJob : env.listEngineJobs()) {
                if (existingJob != null && "completed".equals(existingJob.stage)) {
                    completedJobIds.add(existingJob.jobId);
                }
            }

            // Sync queue item statuses with already-completed native download records
            boolean queueMutated = false;
            long now = System.currentTimeMillis();
            for (CommuteEpisodeItem item : queue) {
                String id = item.resolveJobId();
                if (completedJobIds.contains(id) && !"synced".equals(item.status)) {
                    item.status = "synced";
                    item.lastError = null;
                    item.updatedAt = now;
                    queueMutated = true;
                }
            }

            List<CommuteEpisodeItem> candidates = selectNextEpisodesToSync(
                queue,
                config.maxEpisodes,
                completedJobIds
            );

            if (candidates.isEmpty()) {
                if (queueMutated) {
                    env.saveQueue(queue);
                }
                env.recordRunResult(System.currentTimeMillis(), 0, null);
                resultFuture.set(Result.success());
                return;
            }

            tryPromoteToForeground(env, candidates.size(), callbackExecutor);

            List<String> activeJobIds = new ArrayList<>();
            Map<String, CommuteEpisodeItem> itemByJobId = new HashMap<>();
            String initialError = null;
            boolean initialTransientFailure = false;

            for (CommuteEpisodeItem item : candidates) {
                if (stoppedFlag.get()) break;

                String id = item.resolveJobId();
                DownloadCheckpointStore.JobRecord existing = env.getJobRecord(id);

                if (existing != null) {
                    if ("completed".equals(existing.stage)) {
                        item.status = "synced";
                        item.lastError = null;
                        item.updatedAt = System.currentTimeMillis();
                        queueMutated = true;
                        continue;
                    }
                    if (NativeDownloadEngine.isRunningStage(existing.stage)) {
                        item.status = "syncing";
                        item.updatedAt = System.currentTimeMillis();
                        queueMutated = true;
                        activeJobIds.add(id);
                        itemByJobId.put(id, item);
                        continue;
                    }
                    if ("paused".equals(existing.stage)) {
                        // Never auto-resume jobs explicitly paused by the user.
                        if ("Paused by user".equals(existing.pauseReason)) {
                            continue;
                        }
                        if (env.resumeDownloadInWorker(id)) {
                            item.status = "syncing";
                            item.lastError = null;
                            item.updatedAt = System.currentTimeMillis();
                            queueMutated = true;
                            activeJobIds.add(id);
                            itemByJobId.put(id, item);
                            continue;
                        }
                    }
                }

                DownloadCheckpointStore.JobRecord rec = toJobRecord(item, config);
                if (rec == null) {
                    item.status = "failed";
                    item.lastError = "No valid public HTTPS URL for commute sync.";
                    item.updatedAt = System.currentTimeMillis();
                    queueMutated = true;
                    continue;
                }

                try {
                    env.startDownloadInWorker(rec);
                    item.status = "syncing";
                    item.lastError = null;
                    item.updatedAt = System.currentTimeMillis();
                    queueMutated = true;
                    activeJobIds.add(id);
                    itemByJobId.put(id, item);
                } catch (Exception e) {
                    String msg = e.getMessage() != null ? e.getMessage() : "Could not start commute download.";
                    item.status = "failed";
                    item.lastError = msg;
                    item.updatedAt = System.currentTimeMillis();
                    queueMutated = true;
                    initialError = msg;
                    initialTransientFailure = true;
                }
            }

            if (queueMutated) {
                env.saveQueue(queue);
            }

            if (activeJobIds.isEmpty()) {
                env.recordRunResult(System.currentTimeMillis(), 0, initialError);
                if (stoppedFlag.get()) {
                    resultFuture.set(Result.retry());
                } else if (initialTransientFailure && runAttemptCount < MAX_RETRY_ATTEMPTS) {
                    resultFuture.set(Result.retry());
                } else {
                    resultFuture.set(Result.success());
                }
                return;
            }

            inFlightIds.clear();
            inFlightIds.addAll(activeJobIds);

            if (stoppedFlag.get()) {
                handleSyncStopped(env, stoppedFlag, inFlightIds, resultFuture);
                return;
            }

            final String capturedInitialError = initialError;
            final boolean capturedInitialFailure = initialTransientFailure;

            CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> batchFuture =
                env.awaitBatchCompletion(activeJobIds);
            batchFuture.whenComplete((terminalMap, err) -> {
                try {
                    Map<String, DownloadCheckpointStore.JobRecord> resolved =
                        terminalMap != null ? terminalMap : Collections.emptyMap();
                    int syncedCount = 0;
                    String lastError = capturedInitialError;
                    boolean hadFailure = capturedInitialFailure;
                    boolean hadTransientPause = false;
                    long finishedAt = System.currentTimeMillis();

                    for (String id : activeJobIds) {
                        CommuteEpisodeItem item = itemByJobId.get(id);
                        if (item == null) continue;
                        DownloadCheckpointStore.JobRecord finalRec = resolved.get(id);
                        if (finalRec == null) {
                            item.status = "queued";
                            item.updatedAt = finishedAt;
                            hadTransientPause = true;
                            continue;
                        }
                        if ("completed".equals(finalRec.stage)) {
                            item.status = "synced";
                            item.lastError = null;
                            item.updatedAt = finishedAt;
                            syncedCount += 1;
                        } else if ("failed".equals(finalRec.stage)) {
                            String msg = finalRec.errorMessage != null && !finalRec.errorMessage.isEmpty()
                                ? finalRec.errorMessage
                                : "Download failed.";
                            item.status = "failed";
                            item.lastError = msg;
                            item.updatedAt = finishedAt;
                            lastError = msg;
                            hadFailure = true;
                        } else if ("cancelled".equals(finalRec.stage)) {
                            item.status = "failed";
                            item.lastError = "Download cancelled.";
                            item.updatedAt = finishedAt;
                        } else if ("paused".equals(finalRec.stage)) {
                            item.status = "queued";
                            item.updatedAt = finishedAt;
                            if (!"Paused by user".equals(finalRec.pauseReason)) {
                                hadTransientPause = true;
                            }
                        }
                    }

                    env.saveQueue(queue);
                    env.recordRunResult(System.currentTimeMillis(), syncedCount, lastError);

                    if (stoppedFlag.get() || err != null || hadTransientPause) {
                        resultFuture.set(Result.retry());
                    } else if (hadFailure && syncedCount == 0 && runAttemptCount < MAX_RETRY_ATTEMPTS) {
                        resultFuture.set(Result.retry());
                    } else {
                        resultFuture.set(Result.success());
                    }
                } catch (Exception callbackErr) {
                    resultFuture.set(Result.retry());
                }
            });
        } catch (Exception e) {
            resultFuture.set(Result.retry());
        }
    }

    static void handleSyncStopped(
        @Nullable SyncEnvironment env,
        @NonNull AtomicBoolean stoppedFlag,
        @NonNull List<String> inFlightIds,
        @Nullable NativeDownloadEngine.SettableListenableFuture<Result> resultFuture
    ) {
        stoppedFlag.set(true);
        if (env != null) {
            for (String jobId : inFlightIds) {
                if (jobId == null || jobId.isEmpty()) continue;
                try {
                    DownloadCheckpointStore.JobRecord rec = env.getJobRecord(jobId);
                    if (rec != null && NativeDownloadEngine.isRunningStage(rec.stage)) {
                        env.pauseDownload(jobId, "Resuming…");
                    }
                } catch (Exception ignored) {
                    /* ignore cleanup errors on stop */
                }
            }
        }
        if (resultFuture != null) {
            resultFuture.set(Result.retry());
        }
    }

    static void tryPromoteToForeground(
        @NonNull SyncEnvironment env,
        int episodeCount,
        @NonNull Executor executor
    ) {
        try {
            ListenableFuture<Void> fgFuture = env.promoteForeground(episodeCount);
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
