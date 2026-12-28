package app.otaku.anime;

import androidx.work.ListenableWorker;

import com.google.common.util.concurrent.ListenableFuture;

import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import app.otaku.anime.download.DownloadCheckpointStore;
import app.otaku.anime.download.NativeDownloadEngine;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class CommuteSyncUnitTest {

    private static CommuteSyncWorker.CommuteEpisodeItem makeEpisode(
        String animeId,
        int ep,
        String playlistUrl,
        boolean watched,
        String status
    ) {
        CommuteSyncWorker.CommuteEpisodeItem item = new CommuteSyncWorker.CommuteEpisodeItem();
        item.animeId = animeId;
        item.title = "Frieren";
        item.ep = ep;
        item.lang = "sub";
        item.playlistUrl = playlistUrl;
        item.watched = watched;
        item.status = status;
        item.aniListId = 154587;
        return item;
    }

    @Test
    public void config_clampsBoundsAndRoundTripsJson() {
        CommuteSyncWorker.CommuteConfig cfg = new CommuteSyncWorker.CommuteConfig();
        cfg.enabled = true;
        cfg.maxEpisodes = 99;
        cfg.intervalHours = 0;
        cfg.wifiOnly = true;
        cfg.requiresBatteryNotLow = true;
        cfg.requiresCharging = true;
        cfg.maxHeight = 720;

        JSONObject json = cfg.toJson();
        CommuteSyncWorker.CommuteConfig parsed = CommuteSyncWorker.CommuteConfig.fromJson(json);

        assertTrue(parsed.enabled);
        assertEquals(CommuteSyncWorker.MAX_EPISODES_LIMIT, parsed.maxEpisodes);
        assertEquals(CommuteSyncWorker.MIN_INTERVAL_HOURS, parsed.intervalHours);
        assertTrue(parsed.wifiOnly);
        assertTrue(parsed.requiresBatteryNotLow);
        assertTrue(parsed.requiresCharging);
        assertEquals(720, parsed.maxHeight);

        assertEquals(1, CommuteSyncWorker.clampMaxEpisodes(-5));
        assertEquals(2, CommuteSyncWorker.clampMaxEpisodes(2));
        assertEquals(3, CommuteSyncWorker.clampMaxEpisodes(10));
        assertEquals(24, CommuteSyncWorker.clampIntervalHours(72));
    }

    @Test
    public void queueJson_roundTripsAndDeduplicatesByJobId() {
        CommuteSyncWorker.CommuteEpisodeItem ep1 = makeEpisode(
            "frieren",
            1,
            "https://cdn.example.com/frieren/ep1/master.m3u8",
            false,
            "queued"
        );
        ep1.backups.add(
            new DownloadCheckpointStore.BackupSource(
                "backup-1",
                "Mirror 1",
                "https://mirror.example.com/frieren/ep1.m3u8"
            )
        );
        CommuteSyncWorker.CommuteEpisodeItem ep1Dup = makeEpisode(
            "frieren",
            1,
            "https://cdn.example.com/frieren/ep1-dup/master.m3u8",
            false,
            "queued"
        );
        CommuteSyncWorker.CommuteEpisodeItem ep2 = makeEpisode(
            "frieren",
            2,
            "https://cdn.example.com/frieren/ep2/master.m3u8",
            false,
            "queued"
        );

        String serialized = CommuteSyncWorker.serializeQueueJson(Arrays.asList(ep1, ep1Dup, ep2));
        List<CommuteSyncWorker.CommuteEpisodeItem> restored =
            CommuteSyncWorker.deserializeQueueJson(serialized);

        assertEquals(2, restored.size());
        assertEquals("commute-frieren-ep1-sub", restored.get(0).resolveJobId());
        assertEquals("commute-frieren-ep2-sub", restored.get(1).resolveJobId());
        assertEquals(1, restored.get(0).backups.size());
        assertEquals("https://mirror.example.com/frieren/ep1.m3u8", restored.get(0).backups.get(0).playlist);
    }

    @Test
    public void selectNextEpisodesToSync_picksNextUnwatchedCapsAtLimitAndSkipsInvalidOrDone() {
        List<CommuteSyncWorker.CommuteEpisodeItem> queue = new ArrayList<>();
        // Already watched -> skip
        queue.add(makeEpisode("show", 1, "https://cdn.example.com/ep1.m3u8", true, "queued"));
        // Already synced -> skip
        queue.add(makeEpisode("show", 2, "https://cdn.example.com/ep2.m3u8", false, "synced"));
        // Completed in NativeDownloadEngine -> skip
        queue.add(makeEpisode("show", 3, "https://cdn.example.com/ep3.m3u8", false, "queued"));
        // Unsafe private URL -> skip
        queue.add(makeEpisode("show", 4, "http://192.168.1.5/ep4.m3u8", false, "queued"));
        // Valid unwatched candidates (ep5, ep6, ep7, ep8)
        queue.add(makeEpisode("show", 5, "https://cdn.example.com/ep5.m3u8", false, "queued"));
        queue.add(makeEpisode("show", 6, "https://cdn.example.com/ep6.m3u8", false, "queued"));
        queue.add(makeEpisode("show", 7, "https://cdn.example.com/ep7.m3u8", false, "queued"));
        queue.add(makeEpisode("show", 8, "https://cdn.example.com/ep8.m3u8", false, "queued"));

        Set<String> completed = new HashSet<>(Collections.singletonList("commute-show-ep3-sub"));

        List<CommuteSyncWorker.CommuteEpisodeItem> picked2 =
            CommuteSyncWorker.selectNextEpisodesToSync(queue, 2, completed);
        assertEquals(2, picked2.size());
        assertEquals(5, picked2.get(0).ep);
        assertEquals(6, picked2.get(1).ep);

        List<CommuteSyncWorker.CommuteEpisodeItem> pickedMax =
            CommuteSyncWorker.selectNextEpisodesToSync(queue, 10, completed);
        assertEquals(3, pickedMax.size());
        assertEquals(5, pickedMax.get(0).ep);
        assertEquals(6, pickedMax.get(1).ep);
        assertEquals(7, pickedMax.get(2).ep);
    }

    @Test
    public void mergeQueue_updatesExistingAndPreservesOrder() {
        CommuteSyncWorker.CommuteEpisodeItem ep1 = makeEpisode(
            "show", 1, "https://cdn.example.com/ep1.m3u8", false, "queued"
        );
        CommuteSyncWorker.CommuteEpisodeItem ep2 = makeEpisode(
            "show", 2, "https://cdn.example.com/ep2.m3u8", false, "queued"
        );
        CommuteSyncWorker.CommuteEpisodeItem ep1Updated = makeEpisode(
            "show", 1, "https://cdn.example.com/ep1-v2.m3u8", true, "synced"
        );
        CommuteSyncWorker.CommuteEpisodeItem ep3 = makeEpisode(
            "show", 3, "https://cdn.example.com/ep3.m3u8", false, "queued"
        );

        List<CommuteSyncWorker.CommuteEpisodeItem> merged = CommuteSyncWorker.mergeQueue(
            Arrays.asList(ep1, ep2),
            Arrays.asList(ep1Updated, ep3),
            false
        );

        assertEquals(3, merged.size());
        assertTrue(merged.get(0).watched);
        assertEquals("https://cdn.example.com/ep1-v2.m3u8", merged.get(0).playlistUrl);
        assertEquals(2, merged.get(1).ep);
        assertEquals(3, merged.get(2).ep);
    }

    @Test
    public void toJobRecord_mapsSafeFieldsAndRejectsUnsafeUrls() {
        CommuteSyncWorker.CommuteConfig cfg = new CommuteSyncWorker.CommuteConfig();
        cfg.maxHeight = 720;

        CommuteSyncWorker.CommuteEpisodeItem valid = makeEpisode(
            "frieren", 4, "https://cdn.example.com/frieren/ep4.m3u8", false, "queued"
        );
        valid.filename = "../../Frieren: Ep 4?.mp4";
        valid.subtitleUrl = "https://cdn.example.com/frieren/ep4.vtt";
        valid.maxHeight = 0; // should fall back to config.maxHeight

        DownloadCheckpointStore.JobRecord rec = CommuteSyncWorker.toJobRecord(valid, cfg);
        assertNotNull(rec);
        assertEquals("commute-frieren-ep4-sub", rec.jobId);
        assertEquals(720, rec.maxHeight);
        assertEquals("saver", rec.speedMode);
        assertEquals("https://cdn.example.com/frieren/ep4.m3u8", rec.activeUrl);
        assertEquals("https://cdn.example.com/frieren/ep4.vtt", rec.subtitleUrl);
        assertFalse(rec.filename.contains(".."));
        assertFalse(rec.filename.contains("/"));

        CommuteSyncWorker.CommuteEpisodeItem unsafe = makeEpisode(
            "frieren", 5, "http://localhost:8080/ep5.m3u8", false, "queued"
        );
        assertNull(CommuteSyncWorker.toJobRecord(unsafe, cfg));
    }

    @Test
    public void commuteSyncWorker_awaitsBatchCompletionAndRecordsAccurateSyncedAndFailedStatuses() throws Exception {
        CommuteSyncWorker.CommuteConfig cfg = new CommuteSyncWorker.CommuteConfig();
        cfg.enabled = true;
        cfg.maxEpisodes = 3;

        CommuteSyncWorker.CommuteEpisodeItem ep1 = makeEpisode(
            "frieren", 1, "https://cdn.example.com/frieren/ep1.m3u8", false, "queued"
        );
        CommuteSyncWorker.CommuteEpisodeItem ep2 = makeEpisode(
            "frieren", 2, "https://cdn.example.com/frieren/ep2.m3u8", false, "queued"
        );
        CommuteSyncWorker.CommuteEpisodeItem ep3UserPaused = makeEpisode(
            "frieren", 3, "https://cdn.example.com/frieren/ep3.m3u8", false, "queued"
        );
        List<CommuteSyncWorker.CommuteEpisodeItem> queue = new ArrayList<>(Arrays.asList(ep1, ep2, ep3UserPaused));

        Map<String, DownloadCheckpointStore.JobRecord> engineJobs = new HashMap<>();
        DownloadCheckpointStore.JobRecord userPausedRec = new DownloadCheckpointStore.JobRecord();
        userPausedRec.jobId = ep3UserPaused.resolveJobId();
        userPausedRec.stage = "paused";
        userPausedRec.pauseReason = "Paused by user";
        engineJobs.put(userPausedRec.jobId, userPausedRec);

        CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> batchCompletion = new CompletableFuture<>();
        AtomicInteger recordedSyncedCount = new AtomicInteger(-1);
        AtomicReference<String> recordedLastError = new AtomicReference<>();
        AtomicBoolean resumedUserPaused = new AtomicBoolean(false);

        CommuteSyncWorker.SyncEnvironment env = new CommuteSyncWorker.SyncEnvironment() {
            @Override public CommuteSyncWorker.CommuteConfig loadConfig() { return cfg; }
            @Override public boolean hasEnoughStorage() { return true; }
            @Override public List<CommuteSyncWorker.CommuteEpisodeItem> loadQueue() { return queue; }
            @Override public void saveQueue(List<CommuteSyncWorker.CommuteEpisodeItem> q) {}
            @Override public void recordRunResult(long runAtMs, int syncedCount, String error) {
                recordedSyncedCount.set(syncedCount);
                recordedLastError.set(error);
            }
            @Override public List<DownloadCheckpointStore.JobRecord> listEngineJobs() {
                return new ArrayList<>(engineJobs.values());
            }
            @Override public DownloadCheckpointStore.JobRecord getJobRecord(String jobId) {
                return engineJobs.get(jobId);
            }
            @Override public DownloadCheckpointStore.JobRecord startDownloadInWorker(
                DownloadCheckpointStore.JobRecord record
            ) {
                record.stage = "downloading";
                engineJobs.put(record.jobId, record);
                return record;
            }
            @Override public boolean resumeDownloadInWorker(String jobId) {
                if (userPausedRec.jobId.equals(jobId)) {
                    resumedUserPaused.set(true);
                }
                return true;
            }
            @Override public boolean pauseDownload(String jobId, String reason) {
                DownloadCheckpointStore.JobRecord rec = engineJobs.get(jobId);
                if (rec != null) {
                    rec.stage = "paused";
                    rec.pauseReason = reason;
                }
                return true;
            }
            @Override public CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> awaitBatchCompletion(
                Collection<String> jobIds
            ) {
                return batchCompletion;
            }
            @Override public ListenableFuture<Void> promoteForeground(int episodeCount) {
                throw new IllegalStateException("Background FGS not allowed");
            }
        };

        AtomicBoolean stopped = new AtomicBoolean(false);
        List<String> inFlight = new CopyOnWriteArrayList<>();
        NativeDownloadEngine.SettableListenableFuture<ListenableWorker.Result> resultFuture =
            new NativeDownloadEngine.SettableListenableFuture<>();

        CommuteSyncWorker.executeCommuteSync(env, false, 0, stopped, inFlight, resultFuture, Runnable::run);

        assertFalse("Must never auto-resume user-paused episode", resumedUserPaused.get());
        assertEquals(2, inFlight.size());
        assertFalse("Worker must remain alive while commute episodes are downloading", resultFuture.isDone());
        assertEquals("syncing", ep1.status);
        assertEquals("syncing", ep2.status);

        // Complete ep1 and fail ep2
        DownloadCheckpointStore.JobRecord ep1Done = engineJobs.get(ep1.resolveJobId());
        ep1Done.stage = "completed";
        DownloadCheckpointStore.JobRecord ep2Fail = engineJobs.get(ep2.resolveJobId());
        ep2Fail.stage = "failed";
        ep2Fail.errorMessage = "HTTP 503";

        Map<String, DownloadCheckpointStore.JobRecord> terminal = new HashMap<>();
        terminal.put(ep1.resolveJobId(), ep1Done);
        terminal.put(ep2.resolveJobId(), ep2Fail);
        batchCompletion.complete(terminal);

        assertEquals(ListenableWorker.Result.success(), resultFuture.get(1, TimeUnit.SECONDS));
        assertEquals("synced", ep1.status);
        assertNull(ep1.lastError);
        assertEquals("failed", ep2.status);
        assertEquals("HTTP 503", ep2.lastError);
        assertEquals(1, recordedSyncedCount.get());
        assertEquals("HTTP 503", recordedLastError.get());
    }

    @Test
    public void commuteSyncWorker_onStoppedPausesAllInFlightJobsWithResumingAndReturnsRetry() throws Exception {
        Map<String, DownloadCheckpointStore.JobRecord> engineJobs = new HashMap<>();
        DownloadCheckpointStore.JobRecord rec1 = new DownloadCheckpointStore.JobRecord();
        rec1.jobId = "commute-show-ep1-sub";
        rec1.stage = "downloading";
        engineJobs.put(rec1.jobId, rec1);

        DownloadCheckpointStore.JobRecord rec2 = new DownloadCheckpointStore.JobRecord();
        rec2.jobId = "commute-show-ep2-sub";
        rec2.stage = "preparing";
        engineJobs.put(rec2.jobId, rec2);

        CommuteSyncWorker.SyncEnvironment env = new CommuteSyncWorker.SyncEnvironment() {
            @Override public CommuteSyncWorker.CommuteConfig loadConfig() { return new CommuteSyncWorker.CommuteConfig(); }
            @Override public boolean hasEnoughStorage() { return true; }
            @Override public List<CommuteSyncWorker.CommuteEpisodeItem> loadQueue() { return Collections.emptyList(); }
            @Override public void saveQueue(List<CommuteSyncWorker.CommuteEpisodeItem> queue) {}
            @Override public void recordRunResult(long runAtMs, int syncedCount, String error) {}
            @Override public List<DownloadCheckpointStore.JobRecord> listEngineJobs() { return Collections.emptyList(); }
            @Override public DownloadCheckpointStore.JobRecord getJobRecord(String jobId) { return engineJobs.get(jobId); }
            @Override public DownloadCheckpointStore.JobRecord startDownloadInWorker(DownloadCheckpointStore.JobRecord r) { return r; }
            @Override public boolean resumeDownloadInWorker(String jobId) { return true; }
            @Override public boolean pauseDownload(String jobId, String reason) {
                DownloadCheckpointStore.JobRecord rec = engineJobs.get(jobId);
                if (rec != null) {
                    rec.stage = "paused";
                    rec.pauseReason = reason;
                }
                return true;
            }
            @Override public CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> awaitBatchCompletion(
                Collection<String> jobIds
            ) { return new CompletableFuture<>(); }
            @Override public ListenableFuture<Void> promoteForeground(int episodeCount) { return null; }
        };

        AtomicBoolean stopped = new AtomicBoolean(false);
        List<String> inFlight = new CopyOnWriteArrayList<>(Arrays.asList(rec1.jobId, rec2.jobId));
        NativeDownloadEngine.SettableListenableFuture<ListenableWorker.Result> resultFuture =
            new NativeDownloadEngine.SettableListenableFuture<>();

        CommuteSyncWorker.handleSyncStopped(env, stopped, inFlight, resultFuture);

        assertTrue(stopped.get());
        assertEquals("paused", rec1.stage);
        assertEquals("Resuming…", rec1.pauseReason);
        assertEquals("paused", rec2.stage);
        assertEquals("Resuming…", rec2.pauseReason);
        assertEquals(ListenableWorker.Result.retry(), resultFuture.get(1, TimeUnit.SECONDS));
    }
}
