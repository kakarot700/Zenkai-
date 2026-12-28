package app.otaku.anime.download;

import androidx.work.ListenableWorker;

import org.junit.Test;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class NativeDownloadEngineUnitTest {

    @Test
    public void urlValidator_acceptsPublicHttpsAndRejectsPrivateAndUnsafe() {
        assertTrue(DownloadUrlValidator.isSafePublicHttpsUrl("https://cdn.megaplay.buzz/video/master.m3u8"));
        assertTrue(DownloadUrlValidator.isSafePublicHttpsUrl("https://zenkai.devs.surf/api/media?u=1"));
        assertTrue(DownloadUrlValidator.isSafePublicHttpsUrl("https://fcdn.example.com/seg.ts"));
        assertTrue(DownloadUrlValidator.isSafePublicHttpsUrl("https://fdn.megaplay.buzz/master.m3u8"));

        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("http://cdn.megaplay.buzz/master.m3u8"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://localhost/master.m3u8"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://sub.localhost/master.m3u8"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://127.0.0.1/master.m3u8"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://10.0.0.5/master.m3u8"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://192.168.1.10/master.m3u8"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://172.16.0.1/master.m3u8"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://172.31.255.255/master.m3u8"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://169.254.169.254/latest/meta-data/"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://[::1]/master.m3u8"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://[fc00::1]/a.ts"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://[fd12::1]/a.ts"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("https://[fe80::1]/a.ts"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("file:///etc/passwd"));
        assertFalse(DownloadUrlValidator.isSafePublicHttpsUrl("javascript:alert(1)"));
    }

    @Test
    public void cdnHeaderResolver_setsExpectedRefererOriginAndRelayFallback() {
        Map<String, String> kuroko = CdnHeaderResolver.buildCdnHeaders("https://sssrr.org/hls/seg1.ts", null);
        assertEquals("https://kuroko.cc/", kuroko.get("Referer"));
        assertEquals("https://kuroko.cc", kuroko.get("Origin"));
        assertEquals(CdnHeaderResolver.USER_AGENT, kuroko.get("User-Agent"));

        Map<String, String> zoko = CdnHeaderResolver.buildCdnHeaders("https://dramahot.top/hls/master.m3u8", null);
        assertEquals("https://zokoanime.video/", zoko.get("Referer"));
        assertEquals("https://zokoanime.video", zoko.get("Origin"));

        String relay = CdnHeaderResolver.buildRelayFallbackUrl(
            "https://zenkai.devs.surf/",
            "https://cdn.example.com/seg1.ts"
        );
        assertNotNull(relay);
        assertTrue(relay.startsWith("https://zenkai.devs.surf/api/media?u=https%3A%2F%2Fcdn.example.com"));
        assertNull(CdnHeaderResolver.buildRelayFallbackUrl("http://localhost:3000", "https://cdn.example.com/a.ts"));
    }

    @Test
    public void hlsParser_parsesMasterVariantsMediaSegmentsClipAndFailoverAlignment() {
        String master =
            "#EXTM3U\n" +
            "#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\n" +
            "720p/index.m3u8\n" +
            "#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1920x1080\n" +
            "1080p/index.m3u8\n";

        assertTrue(HlsPlaylistParser.isMasterPlaylist(master));
        List<HlsPlaylistParser.Variant> variants = HlsPlaylistParser.parseMasterVariants(
            "https://cdn.example.com/anime/master.m3u8",
            master
        );
        assertEquals(2, variants.size());
        assertEquals("https://cdn.example.com/anime/720p/index.m3u8", variants.get(0).url);

        HlsPlaylistParser.Variant picked720 = HlsPlaylistParser.pickVariant(variants, 720, 1080);
        assertNotNull(picked720);
        assertEquals(720, picked720.height);

        HlsPlaylistParser.Variant pickedAuto = HlsPlaylistParser.pickVariant(variants, 0, 1080);
        assertNotNull(pickedAuto);
        assertEquals(1080, pickedAuto.height);

        String media =
            "#EXTM3U\n" +
            "#EXT-X-MEDIA-SEQUENCE:10\n" +
            "#EXT-X-MAP:URI=\"init.mp4\"\n" +
            "#EXTINF:6.0,\n" +
            "seg0.m4s\n" +
            "#EXTINF:6.0,\n" +
            "seg1.m4s\n" +
            "#EXTINF:6.0,\n" +
            "seg2.m4s\n";

        HlsPlaylistParser.MediaPlaylist pl = HlsPlaylistParser.parseMediaPlaylist(
            "https://cdn.example.com/anime/720p/index.m3u8",
            media,
            -1,
            -1
        );
        assertEquals(3, pl.segments.size());
        assertTrue(pl.hasInitMap);
        assertEquals(10L, pl.mediaSequence);
        assertEquals("https://cdn.example.com/anime/720p/init.mp4", pl.segments.get(0).mapUri);
        assertEquals(1, HlsPlaylistParser.findAlignedSegmentIndex(pl.segments, 7.5));

        HlsPlaylistParser.MediaPlaylist clipped = HlsPlaylistParser.parseMediaPlaylist(
            "https://cdn.example.com/anime/720p/index.m3u8",
            media,
            5.0,
            11.0
        );
        assertEquals(2, clipped.segments.size());
    }

    @Test
    public void checkpointStore_persistsAndReloadsAtomically() throws Exception {
        File tmpDir = Files.createTempDirectory("zenkai-cp-test").toFile();
        try {
            DownloadCheckpointStore store = new DownloadCheckpointStore(tmpDir);
            DownloadCheckpointStore.JobRecord rec = new DownloadCheckpointStore.JobRecord();
            rec.jobId = "job-frieren-ep5";
            rec.title = "Frieren";
            rec.ep = 5;
            rec.lang = "sub";
            rec.filename = "Frieren - E05.mp4";
            rec.stage = "paused";
            rec.pauseReason = "Waiting for connection…";
            rec.activeUrl = "https://cdn.example.com/master.m3u8";
            rec.totalUnits = 120;
            rec.completedCount = 2;
            rec.completedIndices.add(0);
            rec.completedIndices.add(1);
            rec.bytesDownloaded = 2_500_000L;
            rec.elapsedSeconds = 12.0;
            rec.backups.add(new DownloadCheckpointStore.BackupSource("kuroko", "Kuroko", "https://kuroko.cc/m.m3u8"));
            rec.failedSourceIds.add("megaplay");

            store.save(rec);

            DownloadCheckpointStore.JobRecord loaded = store.load("job-frieren-ep5");
            assertNotNull(loaded);
            assertEquals("Frieren", loaded.title);
            assertEquals(5, loaded.ep);
            assertEquals("paused", loaded.stage);
            assertEquals(2, loaded.completedIndices.size());
            assertTrue(loaded.completedIndices.contains(1));
            assertEquals(1, loaded.backups.size());
            assertEquals("kuroko", loaded.backups.get(0).sourceId);
            assertEquals(1, loaded.failedSourceIds.size());
            assertEquals(1, store.listAll().size());

            store.delete("job-frieren-ep5");
            assertNull(store.load("job-frieren-ep5"));
        } finally {
            deleteDir(tmpDir);
        }
    }

    @Test
    public void hedgedExecution_doesNotDeadlockWhenBatchSizeExceedsConcurrency() throws Exception {
        int concurrency = 4;
        int batchSize = concurrency * 2;
        ExecutorService workerPool = Executors.newFixedThreadPool(concurrency);
        ExecutorService hedgePool = Executors.newCachedThreadPool();
        try {
            List<Future<String>> futures = new ArrayList<>();
            for (int i = 0; i < batchSize; i++) {
                final int segIdx = i;
                final AtomicInteger attempts = new AtomicInteger(0);
                futures.add(workerPool.submit(() -> {
                    byte[] data = NativeDownloadEngine.executeWithHedging(
                        () -> {
                            int attempt = attempts.incrementAndGet();
                            // Simulate one straggler primary whose hedge completes immediately
                            if (segIdx == 0 && attempt == 1) {
                                Thread.sleep(2_000L);
                            }
                            return ("seg-" + segIdx + "-attempt-" + attempt).getBytes(StandardCharsets.UTF_8);
                        },
                        hedgePool,
                        50L,
                        20L,
                        40,
                        null
                    );
                    return new String(data, StandardCharsets.UTF_8);
                }));
            }

            for (int i = 0; i < batchSize; i++) {
                String result = futures.get(i).get(5, TimeUnit.SECONDS);
                assertTrue("Unexpected segment result: " + result, result.startsWith("seg-" + i + "-attempt-"));
                if (i == 0) {
                    assertEquals("seg-0-attempt-2", result);
                }
            }
        } finally {
            hedgePool.shutdownNow();
            workerPool.shutdownNow();
        }
    }

    @Test
    public void shouldAutoResume_includesNetworkAndProcessRestartPausedJobs() {
        DownloadCheckpointStore.JobRecord netPaused = new DownloadCheckpointStore.JobRecord();
        netPaused.stage = "paused";
        netPaused.pauseReason = "Waiting for connection…";
        assertTrue(NativeDownloadEngine.shouldAutoResume(netPaused));

        DownloadCheckpointStore.JobRecord processPaused = new DownloadCheckpointStore.JobRecord();
        processPaused.stage = "paused";
        processPaused.pauseReason = "Resuming…";
        assertTrue(NativeDownloadEngine.shouldAutoResume(processPaused));

        DownloadCheckpointStore.JobRecord userPaused = new DownloadCheckpointStore.JobRecord();
        userPaused.stage = "paused";
        userPaused.pauseReason = "Paused by user";
        assertFalse(NativeDownloadEngine.shouldAutoResume(userPaused));
    }

    @Test
    public void hedgedExecutionCancellable_cancelsLosingAttemptImmediately() throws Exception {
        ExecutorService hedgePool = Executors.newCachedThreadPool();
        AtomicInteger attempts = new AtomicInteger(0);
        AtomicInteger primaryCancelled = new AtomicInteger(0);
        try {
            long startedMs = System.currentTimeMillis();
            byte[] result = NativeDownloadEngine.executeWithHedgingCancellable(
                (activeCallRef) -> {
                    int attempt = attempts.incrementAndGet();
                    if (attempt == 1) {
                        // Register a stub cancellable call and sleep like a stalled primary
                        activeCallRef.set(new okhttp3.Call() {
                            private volatile boolean canceled = false;
                            @Override public okhttp3.Request request() { return null; }
                            @Override public okhttp3.Response execute() { return null; }
                            @Override public void enqueue(okhttp3.Callback responseCallback) {}
                            @Override public void cancel() {
                                canceled = true;
                                primaryCancelled.incrementAndGet();
                            }
                            @Override public boolean isExecuted() { return true; }
                            @Override public boolean isCanceled() { return canceled; }
                            @Override public okio.Timeout timeout() { return okio.Timeout.NONE; }
                            @Override public okhttp3.Call clone() { return this; }
                        });
                        Thread.sleep(2_000L);
                    }
                    return ("attempt-" + attempt).getBytes(StandardCharsets.UTF_8);
                },
                hedgePool,
                40L,
                15L,
                30,
                null
            );
            long elapsedMs = System.currentTimeMillis() - startedMs;
            assertEquals("attempt-2", new String(result, StandardCharsets.UTF_8));
            assertTrue("Losing primary OkHttp Call must be cancelled", primaryCancelled.get() >= 1);
            assertTrue("CountDownLatch wake should finish well before stalled primary (elapsed=" + elapsedMs + "ms)", elapsedMs < 500L);
        } finally {
            hedgePool.shutdownNow();
        }
    }

    @Test
    public void speedModes_scaleHlsAndRangeConcurrencyAppropriately() {
        assertEquals(16, NativeDownloadEngine.concurrencyForSpeedMode("turbo"));
        assertEquals(10, NativeDownloadEngine.concurrencyForSpeedMode("balanced"));
        assertEquals(4, NativeDownloadEngine.concurrencyForSpeedMode("saver"));

        assertEquals(8, NativeDownloadEngine.rangeConcurrencyForSpeedMode("turbo"));
        assertEquals(6, NativeDownloadEngine.rangeConcurrencyForSpeedMode("balanced"));
        assertEquals(3, NativeDownloadEngine.rangeConcurrencyForSpeedMode("saver"));
    }

    @Test
    public void primaryJobSelection_separatesRunningJobsFromPausedJobs() {
        assertTrue(NativeDownloadEngine.isRunningStage("resolving"));
        assertTrue(NativeDownloadEngine.isRunningStage("preparing"));
        assertTrue(NativeDownloadEngine.isRunningStage("downloading"));
        assertTrue(NativeDownloadEngine.isRunningStage("saving"));
        assertFalse(NativeDownloadEngine.isRunningStage("paused"));
        assertFalse(NativeDownloadEngine.isRunningStage("completed"));
        assertFalse(NativeDownloadEngine.isRunningStage("failed"));
        assertFalse(NativeDownloadEngine.isRunningStage("cancelled"));

        assertTrue(NativeDownloadEngine.isTerminalStage("completed"));
        assertTrue(NativeDownloadEngine.isTerminalStage("paused"));
        assertTrue(NativeDownloadEngine.isTerminalStage("cancelled"));
        assertTrue(NativeDownloadEngine.isTerminalStage("failed"));
        assertFalse(NativeDownloadEngine.isTerminalStage("downloading"));

        DownloadCheckpointStore.JobRecord pausedOld = new DownloadCheckpointStore.JobRecord();
        pausedOld.jobId = "job-paused-old";
        pausedOld.stage = "paused";
        pausedOld.pauseReason = "Paused by user";
        pausedOld.updatedAt = 100L;

        DownloadCheckpointStore.JobRecord pausedNew = new DownloadCheckpointStore.JobRecord();
        pausedNew.jobId = "job-paused-new";
        pausedNew.stage = "paused";
        pausedNew.pauseReason = "Waiting for connection…";
        pausedNew.updatedAt = 300L;

        DownloadCheckpointStore.JobRecord completed = new DownloadCheckpointStore.JobRecord();
        completed.jobId = "job-done";
        completed.stage = "completed";
        completed.updatedAt = 500L;

        // Only paused + completed jobs -> no running job, newest paused job selected.
        List<DownloadCheckpointStore.JobRecord> pausedOnly = Arrays.asList(pausedOld, pausedNew, completed);
        assertNull(NativeDownloadEngine.selectPrimaryRunningJob(pausedOnly));
        DownloadCheckpointStore.JobRecord primaryPaused = NativeDownloadEngine.selectPrimaryPausedJob(pausedOnly);
        assertNotNull(primaryPaused);
        assertEquals("job-paused-new", primaryPaused.jobId);

        // Add running jobs -> running job selected independently from paused job.
        DownloadCheckpointStore.JobRecord downloading = new DownloadCheckpointStore.JobRecord();
        downloading.jobId = "job-running";
        downloading.stage = "downloading";
        downloading.updatedAt = 200L;

        DownloadCheckpointStore.JobRecord saving = new DownloadCheckpointStore.JobRecord();
        saving.jobId = "job-saving";
        saving.stage = "saving";
        saving.updatedAt = 400L;

        List<DownloadCheckpointStore.JobRecord> mixed = Arrays.asList(pausedOld, downloading, pausedNew, saving);
        DownloadCheckpointStore.JobRecord primaryRunning = NativeDownloadEngine.selectPrimaryRunningJob(mixed);
        assertNotNull(primaryRunning);
        assertEquals("job-saving", primaryRunning.jobId);
        assertEquals("job-paused-new", NativeDownloadEngine.selectPrimaryPausedJob(mixed).jobId);
    }

    @Test
    public void completionTracker_awaitsSingleAndBatchTerminalStatesWithoutRace() throws Exception {
        NativeDownloadEngine.CompletionTracker tracker = new NativeDownloadEngine.CompletionTracker();

        DownloadCheckpointStore.JobRecord job1 = new DownloadCheckpointStore.JobRecord();
        job1.jobId = "ep-1";
        job1.stage = "downloading";

        DownloadCheckpointStore.JobRecord job2 = new DownloadCheckpointStore.JobRecord();
        job2.jobId = "ep-2";
        job2.stage = "preparing";

        Map<String, DownloadCheckpointStore.JobRecord> activeMap = new HashMap<>();
        activeMap.put("ep-1", job1);
        activeMap.put("ep-2", job2);

        tracker.markActive("ep-1");
        tracker.markActive("ep-2");

        CompletableFuture<DownloadCheckpointStore.JobRecord> singleFuture = tracker.awaitJob("ep-1", job1);
        CompletableFuture<Map<String, DownloadCheckpointStore.JobRecord>> batchFuture =
            tracker.awaitBatch(Arrays.asList("ep-1", "ep-2"), activeMap);

        assertFalse("Single future must remain pending while downloading", singleFuture.isDone());
        assertFalse("Batch future must remain pending while jobs are active", batchFuture.isDone());

        // Complete job 1 and remove from active map (simulating NativeDownloadEngine completion cleanup)
        job1.stage = "completed";
        activeMap.remove("ep-1");
        tracker.notifyTerminal(job1);

        assertTrue("Single future must resolve on terminal completed stage", singleFuture.isDone());
        assertEquals("completed", singleFuture.get(1, TimeUnit.SECONDS).stage);
        assertFalse("Batch future must still wait for ep-2", batchFuture.isDone());

        // Calling awaitJob after removal must still resolve immediately via terminal snapshot
        CompletableFuture<DownloadCheckpointStore.JobRecord> lateWaiter = tracker.awaitJob("ep-1", null);
        assertTrue(lateWaiter.isDone());
        assertEquals("completed", lateWaiter.get(1, TimeUnit.SECONDS).stage);

        // Pause job 2 -> batch future now resolves with both terminal records
        job2.stage = "paused";
        job2.pauseReason = "Waiting for connection…";
        tracker.notifyTerminal(job2);

        assertTrue("Batch future must resolve once all jobs reach terminal states", batchFuture.isDone());
        Map<String, DownloadCheckpointStore.JobRecord> results = batchFuture.get(1, TimeUnit.SECONDS);
        assertEquals(2, results.size());
        assertEquals("completed", results.get("ep-1").stage);
        assertEquals("paused", results.get("ep-2").stage);
    }

    @Test
    public void downloadService_executeTimeoutShutdownPausesSchedulesReleasesAndStopsSelf() {
        List<String> pausedReasons = new ArrayList<>();
        List<String> enqueuedJobIds = new ArrayList<>();
        AtomicBoolean wakeLockReleased = new AtomicBoolean(false);
        AtomicBoolean foregroundStopped = new AtomicBoolean(false);
        AtomicReference<DownloadCheckpointStore.JobRecord> postedPausedNotif = new AtomicReference<>();
        AtomicBoolean cancelledProgressNotif = new AtomicBoolean(false);
        AtomicBoolean stoppedSelf = new AtomicBoolean(false);

        DownloadCheckpointStore.JobRecord pausedRecord = new DownloadCheckpointStore.JobRecord();
        pausedRecord.jobId = "job-timeout-1";
        pausedRecord.stage = "paused";
        pausedRecord.pauseReason = "Resuming…";

        ZenkaiDownloadService.executeTimeoutShutdown(new ZenkaiDownloadService.TimeoutCallbacks() {
            @Override
            public List<String> pauseRunningJobs(String reason) {
                pausedReasons.add(reason);
                return Collections.singletonList("job-timeout-1");
            }

            @Override
            public void enqueueWorker(String jobId) {
                enqueuedJobIds.add(jobId);
            }

            @Override
            public void releaseWakeLock() {
                wakeLockReleased.set(true);
            }

            @Override
            public void stopForegroundIfStarted() {
                foregroundStopped.set(true);
            }

            @Override
            public DownloadCheckpointStore.JobRecord getPrimaryPausedJob() {
                return pausedRecord;
            }

            @Override
            public void postPausedNotification(DownloadCheckpointStore.JobRecord job) {
                postedPausedNotif.set(job);
            }

            @Override
            public void cancelProgressNotification() {
                cancelledProgressNotif.set(true);
            }

            @Override
            public void stopSelfService() {
                stoppedSelf.set(true);
            }
        });

        assertEquals(Collections.singletonList("Resuming…"), pausedReasons);
        assertEquals(Collections.singletonList("job-timeout-1"), enqueuedJobIds);
        assertTrue(wakeLockReleased.get());
        assertTrue(foregroundStopped.get());
        assertEquals(pausedRecord, postedPausedNotif.get());
        assertFalse(cancelledProgressNotif.get());
        assertTrue(stoppedSelf.get());
    }

    @Test
    public void downloadWorker_awaitsCompletionHandlesForegroundRestrictionAndRespectsUserPause() throws Exception {
        Executor directExecutor = Runnable::run;

        // 1. User-paused job must never be auto-resumed
        DownloadCheckpointStore.JobRecord userPaused = new DownloadCheckpointStore.JobRecord();
        userPaused.jobId = "job-user-paused";
        userPaused.stage = "paused";
        userPaused.pauseReason = "Paused by user";

        AtomicBoolean resumedUserPaused = new AtomicBoolean(false);
        NativeDownloadEngine.SettableListenableFuture<ListenableWorker.Result> userPausedResult =
            new NativeDownloadEngine.SettableListenableFuture<>();

        ZenkaiDownloadWorker.executeDownloadWork(
            "job-user-paused",
            new ZenkaiDownloadWorker.EngineBridge() {
                @Override public DownloadCheckpointStore.JobRecord getJobRecord(String jobId) { return userPaused; }
                @Override public boolean resumeDownloadInWorker(String jobId) { resumedUserPaused.set(true); return true; }
                @Override public boolean pauseDownload(String jobId, String reason) { return true; }
                @Override public CompletableFuture<DownloadCheckpointStore.JobRecord> awaitJobCompletion(String jobId) {
                    return new CompletableFuture<>();
                }
            },
            record -> { throw new IllegalStateException("Foreground start not allowed"); },
            new AtomicBoolean(false),
            userPausedResult,
            directExecutor
        );
        assertFalse("Must not auto-resume user-paused job", resumedUserPaused.get());
        assertEquals(ListenableWorker.Result.success(), userPausedResult.get(1, TimeUnit.SECONDS));

        // 2. Resumable job awaits terminal completion even if setForegroundAsync throws
        DownloadCheckpointStore.JobRecord job = new DownloadCheckpointStore.JobRecord();
        job.jobId = "job-bg-1";
        job.stage = "paused";
        job.pauseReason = "Waiting for connection…";

        CompletableFuture<DownloadCheckpointStore.JobRecord> engineCompletion = new CompletableFuture<>();
        AtomicBoolean resumedInWorker = new AtomicBoolean(false);
        NativeDownloadEngine.SettableListenableFuture<ListenableWorker.Result> workerResult =
            new NativeDownloadEngine.SettableListenableFuture<>();

        ZenkaiDownloadWorker.executeDownloadWork(
            "job-bg-1",
            new ZenkaiDownloadWorker.EngineBridge() {
                @Override public DownloadCheckpointStore.JobRecord getJobRecord(String jobId) { return job; }
                @Override public boolean resumeDownloadInWorker(String jobId) {
                    resumedInWorker.set(true);
                    job.stage = "downloading";
                    job.pauseReason = null;
                    return true;
                }
                @Override public boolean pauseDownload(String jobId, String reason) {
                    job.stage = "paused";
                    job.pauseReason = reason;
                    return true;
                }
                @Override public CompletableFuture<DownloadCheckpointStore.JobRecord> awaitJobCompletion(String jobId) {
                    return engineCompletion;
                }
            },
            record -> { throw new IllegalStateException("Background FGS blocked"); },
            new AtomicBoolean(false),
            workerResult,
            directExecutor
        );

        assertTrue("Worker must resume job via worker-safe entrypoint", resumedInWorker.get());
        assertFalse("Worker must NOT return Result.success() while episode is still downloading", workerResult.isDone());

        job.stage = "completed";
        engineCompletion.complete(job);
        assertEquals(ListenableWorker.Result.success(), workerResult.get(1, TimeUnit.SECONDS));

        // 3. Transient network pause resolves to Result.retry()
        DownloadCheckpointStore.JobRecord netPaused = new DownloadCheckpointStore.JobRecord();
        netPaused.jobId = "job-net-pause";
        netPaused.stage = "paused";
        netPaused.pauseReason = "Waiting for connection…";
        assertEquals(ListenableWorker.Result.retry(), ZenkaiDownloadWorker.resultForTerminalRecord(netPaused, false));
    }

    @Test
    public void downloadWorker_onStoppedPausesInFlightJobWithResumingAndReturnsRetry() throws Exception {
        DownloadCheckpointStore.JobRecord running = new DownloadCheckpointStore.JobRecord();
        running.jobId = "job-inflight";
        running.stage = "downloading";

        AtomicReference<String> pausedReason = new AtomicReference<>();
        AtomicBoolean stoppedFlag = new AtomicBoolean(false);
        NativeDownloadEngine.SettableListenableFuture<ListenableWorker.Result> resultFuture =
            new NativeDownloadEngine.SettableListenableFuture<>();

        ZenkaiDownloadWorker.EngineBridge bridge = new ZenkaiDownloadWorker.EngineBridge() {
            @Override public DownloadCheckpointStore.JobRecord getJobRecord(String jobId) { return running; }
            @Override public boolean resumeDownloadInWorker(String jobId) { return true; }
            @Override public boolean pauseDownload(String jobId, String reason) {
                running.stage = "paused";
                running.pauseReason = reason;
                pausedReason.set(reason);
                return true;
            }
            @Override public CompletableFuture<DownloadCheckpointStore.JobRecord> awaitJobCompletion(String jobId) {
                return new CompletableFuture<>();
            }
        };

        ZenkaiDownloadWorker.handleWorkerStopped("job-inflight", bridge, stoppedFlag, resultFuture);

        assertTrue(stoppedFlag.get());
        assertEquals("paused", running.stage);
        assertEquals("Resuming…", pausedReason.get());
        assertEquals(ListenableWorker.Result.retry(), resultFuture.get(1, TimeUnit.SECONDS));
    }

    private static void deleteDir(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) deleteDir(c);
            }
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
