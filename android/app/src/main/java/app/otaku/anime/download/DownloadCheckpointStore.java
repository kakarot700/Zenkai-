package app.otaku.anime.download;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Atomic on-disk JSON checkpoint store for native Android downloads.
 * Persists completed segment/range indices, backup sources, race metadata,
 * and progress state so downloads survive process death and app restarts.
 */
public final class DownloadCheckpointStore {

    public static final class BackupSource {
        public final String sourceId;
        public final String label;
        public final String playlist;

        public BackupSource(String sourceId, String label, String playlist) {
            this.sourceId = sourceId;
            this.label = label;
            this.playlist = playlist;
        }
    }

    public static final class JobRecord {
        public String jobId;
        public String title;
        public int ep;
        public String lang;
        public String routePath;
        public String filename;
        public String mimeType;
        public String stage; // resolving, preparing, downloading, paused, saving, completed, failed, cancelled
        public String pauseReason;
        public String activeUrl;
        public String mediaUrl;
        public String playlistUrl;
        public String sourceId;
        public int quality;
        public int maxHeight;
        public double clipStartSec;
        public double clipEndSec;
        public String subtitleUrl;
        public String speedMode; // turbo, balanced, saver
        public String apiBaseUrl;
        public int malId;
        public int aniListId;
        public String mode; // hls or progressive
        public int totalUnits;
        public int completedCount;
        public final Set<Integer> completedIndices = new HashSet<>();
        public long bytesDownloaded;
        public long totalBytes;
        public double elapsedSeconds;
        public double speedBytesPerSec;
        public double etaSeconds;
        public int percent;
        public String outputUri;
        public String errorMessage;
        public final Map<String, String> headers = new HashMap<>();
        public final List<BackupSource> backups = new ArrayList<>();
        public final List<String> failedSourceIds = new ArrayList<>();
        public long createdAt;
        public long updatedAt;

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("jobId", jobId != null ? jobId : "");
                obj.put("title", title != null ? title : "");
                obj.put("ep", ep);
                obj.put("lang", lang != null ? lang : "sub");
                obj.put("routePath", routePath != null ? routePath : JSONObject.NULL);
                obj.put("filename", filename != null ? filename : "zenkai-episode.mp4");
                obj.put("mimeType", mimeType != null ? mimeType : "video/mp4");
                obj.put("stage", stage != null ? stage : "resolving");
                obj.put("pauseReason", pauseReason != null ? pauseReason : JSONObject.NULL);
                obj.put("activeUrl", activeUrl != null ? activeUrl : "");
                obj.put("mediaUrl", mediaUrl != null ? mediaUrl : JSONObject.NULL);
                obj.put("playlistUrl", playlistUrl != null ? playlistUrl : JSONObject.NULL);
                obj.put("sourceId", sourceId != null ? sourceId : JSONObject.NULL);
                obj.put("quality", quality);
                obj.put("maxHeight", maxHeight);
                obj.put("clipStartSec", clipStartSec);
                obj.put("clipEndSec", clipEndSec);
                obj.put("subtitleUrl", subtitleUrl != null ? subtitleUrl : JSONObject.NULL);
                obj.put("speedMode", speedMode != null ? speedMode : "balanced");
                obj.put("apiBaseUrl", apiBaseUrl != null ? apiBaseUrl : JSONObject.NULL);
                obj.put("malId", malId);
                obj.put("aniListId", aniListId);
                obj.put("mode", mode != null ? mode : "hls");
                obj.put("totalUnits", totalUnits);
                obj.put("completedCount", completedCount);

                JSONArray completedArr = new JSONArray();
                List<Integer> sorted = new ArrayList<>(completedIndices);
                Collections.sort(sorted);
                for (Integer idx : sorted) {
                    completedArr.put(idx);
                }
                obj.put("completedIndices", completedArr);

                obj.put("bytesDownloaded", bytesDownloaded);
                obj.put("totalBytes", totalBytes);
                obj.put("elapsedSeconds", elapsedSeconds);
                obj.put("speedBytesPerSec", speedBytesPerSec);
                obj.put("etaSeconds", etaSeconds);
                obj.put("percent", percent);
                obj.put("outputUri", outputUri != null ? outputUri : JSONObject.NULL);
                obj.put("errorMessage", errorMessage != null ? errorMessage : JSONObject.NULL);

                JSONObject headersObj = new JSONObject();
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    headersObj.put(e.getKey(), e.getValue());
                }
                obj.put("headers", headersObj);

                JSONArray backupsArr = new JSONArray();
                for (BackupSource b : backups) {
                    JSONObject bObj = new JSONObject();
                    bObj.put("sourceId", b.sourceId);
                    bObj.put("label", b.label);
                    bObj.put("playlist", b.playlist);
                    backupsArr.put(bObj);
                }
                obj.put("backups", backupsArr);

                JSONArray failedArr = new JSONArray();
                for (String fid : failedSourceIds) {
                    failedArr.put(fid);
                }
                obj.put("failedSourceIds", failedArr);

                obj.put("createdAt", createdAt);
                obj.put("updatedAt", updatedAt);
            } catch (Exception ignored) {
                /* ignore */
            }
            return obj;
        }

        public static JobRecord fromJson(JSONObject obj) {
            JobRecord r = new JobRecord();
            r.jobId = obj.optString("jobId", "");
            r.title = obj.optString("title", "");
            r.ep = obj.optInt("ep", 1);
            r.lang = obj.optString("lang", "sub");
            r.routePath = obj.isNull("routePath") ? null : obj.optString("routePath", null);
            r.filename = obj.optString("filename", "zenkai-episode.mp4");
            r.mimeType = obj.optString("mimeType", "video/mp4");
            r.stage = obj.optString("stage", "resolving");
            r.pauseReason = obj.isNull("pauseReason") ? null : obj.optString("pauseReason", null);
            r.activeUrl = obj.optString("activeUrl", "");
            r.mediaUrl = obj.isNull("mediaUrl") ? null : obj.optString("mediaUrl", null);
            r.playlistUrl = obj.isNull("playlistUrl") ? null : obj.optString("playlistUrl", null);
            r.sourceId = obj.isNull("sourceId") ? null : obj.optString("sourceId", null);
            r.quality = obj.optInt("quality", 0);
            r.maxHeight = obj.optInt("maxHeight", 1080);
            r.clipStartSec = obj.optDouble("clipStartSec", -1.0);
            r.clipEndSec = obj.optDouble("clipEndSec", -1.0);
            r.subtitleUrl = obj.isNull("subtitleUrl") ? null : obj.optString("subtitleUrl", null);
            r.speedMode = obj.optString("speedMode", "balanced");
            r.apiBaseUrl = obj.isNull("apiBaseUrl") ? null : obj.optString("apiBaseUrl", null);
            r.malId = obj.optInt("malId", 0);
            r.aniListId = obj.optInt("aniListId", 0);
            r.mode = obj.optString("mode", "hls");
            r.totalUnits = obj.optInt("totalUnits", 0);
            r.completedCount = obj.optInt("completedCount", 0);

            JSONArray completedArr = obj.optJSONArray("completedIndices");
            if (completedArr != null) {
                for (int i = 0; i < completedArr.length(); i++) {
                    r.completedIndices.add(completedArr.optInt(i));
                }
            }

            r.bytesDownloaded = obj.optLong("bytesDownloaded", 0L);
            r.totalBytes = obj.optLong("totalBytes", 0L);
            r.elapsedSeconds = obj.optDouble("elapsedSeconds", 0.0);
            r.speedBytesPerSec = obj.optDouble("speedBytesPerSec", 0.0);
            r.etaSeconds = obj.optDouble("etaSeconds", -1.0);
            r.percent = obj.optInt("percent", 0);
            r.outputUri = obj.isNull("outputUri") ? null : obj.optString("outputUri", null);
            r.errorMessage = obj.isNull("errorMessage") ? null : obj.optString("errorMessage", null);

            JSONObject headersObj = obj.optJSONObject("headers");
            if (headersObj != null) {
                Iterator<String> keys = headersObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    r.headers.put(k, headersObj.optString(k, ""));
                }
            }

            JSONArray backupsArr = obj.optJSONArray("backups");
            if (backupsArr != null) {
                for (int i = 0; i < backupsArr.length(); i++) {
                    JSONObject b = backupsArr.optJSONObject(i);
                    if (b != null) {
                        String playlist = b.optString("playlist", "");
                        if (!playlist.isEmpty()) {
                            r.backups.add(
                                new BackupSource(
                                    b.optString("sourceId", ""),
                                    b.optString("label", ""),
                                    playlist
                                )
                            );
                        }
                    }
                }
            }

            JSONArray failedArr = obj.optJSONArray("failedSourceIds");
            if (failedArr != null) {
                for (int i = 0; i < failedArr.length(); i++) {
                    String fid = failedArr.optString(i, "");
                    if (!fid.isEmpty()) r.failedSourceIds.add(fid);
                }
            }

            r.createdAt = obj.optLong("createdAt", System.currentTimeMillis());
            r.updatedAt = obj.optLong("updatedAt", System.currentTimeMillis());
            return r;
        }
    }

    private final File checkpointDir;

    public DownloadCheckpointStore(File rootDir) {
        this.checkpointDir = new File(rootDir, "checkpoints");
        if (!checkpointDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            checkpointDir.mkdirs();
        }
    }

    public synchronized void save(JobRecord record) {
        if (record == null || record.jobId == null || record.jobId.isEmpty()) return;
        record.updatedAt = System.currentTimeMillis();
        File target = fileFor(record.jobId);
        File tmp = new File(checkpointDir, safeId(record.jobId) + ".json.tmp");
        try {
            if (!checkpointDir.exists()) {
                //noinspection ResultOfMethodCallIgnored
                checkpointDir.mkdirs();
            }
            byte[] data = record.toJson().toString().getBytes(StandardCharsets.UTF_8);
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(data);
                fos.getFD().sync();
            }
            if (!tmp.renameTo(target)) {
                try (FileOutputStream fos = new FileOutputStream(target)) {
                    fos.write(data);
                }
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        } catch (IOException ignored) {
            /* ignore transient checkpoint I/O failures */
        }
    }

    public synchronized JobRecord load(String jobId) {
        if (jobId == null || jobId.isEmpty()) return null;
        File file = fileFor(jobId);
        if (!file.exists()) return null;
        return readFile(file);
    }

    public synchronized List<JobRecord> listAll() {
        List<JobRecord> list = new ArrayList<>();
        File[] files = checkpointDir.listFiles();
        if (files == null) return list;
        for (File f : files) {
            if (f.isFile() && f.getName().endsWith(".json")) {
                JobRecord rec = readFile(f);
                if (rec != null && rec.jobId != null && !rec.jobId.isEmpty()) {
                    list.add(rec);
                }
            }
        }
        return list;
    }

    public synchronized void delete(String jobId) {
        if (jobId == null || jobId.isEmpty()) return;
        File f = fileFor(jobId);
        if (f.exists()) {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
    }

    private File fileFor(String jobId) {
        return new File(checkpointDir, safeId(jobId) + ".json");
    }

    private static String safeId(String jobId) {
        return jobId.replaceAll("[^a-zA-Z0-9._-]", "_");
    }

    private static JobRecord readFile(File file) {
        try (FileInputStream fis = new FileInputStream(file)) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) > 0) {
                baos.write(buf, 0, n);
            }
            String text = new String(baos.toByteArray(), StandardCharsets.UTF_8);
            return JobRecord.fromJson(new JSONObject(text));
        } catch (Exception e) {
            return null;
        }
    }
}
