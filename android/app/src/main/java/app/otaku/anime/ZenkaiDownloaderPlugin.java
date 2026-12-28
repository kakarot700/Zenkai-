package app.otaku.anime;

import android.Manifest;
import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.URLUtil;
import android.widget.Toast;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

import app.otaku.anime.download.DownloadCheckpointStore;
import app.otaku.anime.download.DownloadUrlValidator;
import app.otaku.anime.download.NativeDownloadEngine;

/**
 * Native Android download engine bridge for Zenkai (Phase 3):
 *  - `startNativeDownload` / `pauseDownload` / `resumeDownload` / `cancelDownload`
 *    / `getDownloadStatus` / `listDownloads`: 100% native OkHttp + ForegroundService
 *    + WorkManager + on-disk remuxing directly into MediaStore.Downloads with zero
 *    Base64 bridge overhead, no 512 MB cap, and full WebView-detached persistence.
 *  - `downloadUrl`: Enqueues remote HTTPS media into Android's DownloadManager.
 *  - `beginFile` / `appendChunk` / `finishFile` / `abortFile`: Kept for small
 *    non-episode assets (subtitles, screenshots, settings exports), with StatFs
 *    free-space validation instead of a hardcoded 512 MB cap.
 */
@CapacitorPlugin(
    name = "ZenkaiDownloader",
    permissions = {
        @Permission(
            strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE },
            alias = "storage"
        )
    }
)
public class ZenkaiDownloaderPlugin extends Plugin implements NativeDownloadEngine.EventListener {

    private static final String STORAGE_PERMISSION_ALIAS = "storage";
    private static final String STORAGE_PERMISSION_DENIED_MESSAGE =
        "Storage permission is required to save files to Downloads on this Android version.";
    private static final int WRITE_BUFFER_BYTES = 256 * 1024;
    private static final ExecutorService IO_EXECUTOR = Executors.newSingleThreadExecutor(
        new ThreadFactory() {
            @Override
            public Thread newThread(Runnable runnable) {
                Thread t = new Thread(() -> {
                    try {
                        Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND);
                    } catch (Throwable ignored) {
                        /* ignore in non-Android JVM unit test environments */
                    }
                    runnable.run();
                }, "ZenkaiDownloaderIO");
                t.setDaemon(true);
                return t;
            }
        }
    );
    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());

    private static final class ActiveWrite {
        final String filename;
        final String mimeType;
        final OutputStream stream;
        final Uri mediaStoreUri;
        final File legacyFile;
        long bytesWritten = 0L;

        ActiveWrite(
            String filename,
            String mimeType,
            OutputStream stream,
            Uri mediaStoreUri,
            File legacyFile
        ) {
            this.filename = filename;
            this.mimeType = mimeType;
            this.stream = stream;
            this.mediaStoreUri = mediaStoreUri;
            this.legacyFile = legacyFile;
        }
    }

    private final Map<String, ActiveWrite> sessions = new ConcurrentHashMap<>();
    private final Object engineLock = new Object();
    private volatile NativeDownloadEngine engine;
    private volatile boolean destroyed = false;

    @Override
    public void load() {
        super.load();
        destroyed = false;
        try {
            final Context ctx = getContext();
            if (ctx != null) {
                final Context appCtx = ctx.getApplicationContext();
                IO_EXECUTOR.execute(() -> {
                    try {
                        ensureEngineInitialized(appCtx);
                    } catch (Throwable ignored) {
                        /* Guard startup initialization; getEngine() will retry lazily when needed */
                    }
                });
            }
        } catch (Throwable ignored) {
            /* Guard startup initialization against executor or context quirks */
        }
    }

    @Override
    public void onDownloadEvent(String type, DownloadCheckpointStore.JobRecord record) {
        if (record == null || !hasListeners("downloadEvent")) return;
        JSObject payload = serializeRecord(record);
        payload.put("type", type);
        notifyListeners("downloadEvent", payload);
    }

    private boolean hasLegacyStoragePermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return true;
        }
        Context ctx = getContext();
        if (ctx == null) {
            return false;
        }
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.WRITE_EXTERNAL_STORAGE)
            == PackageManager.PERMISSION_GRANTED;
    }

    private NativeDownloadEngine ensureEngineInitialized(Context ctx) {
        NativeDownloadEngine current = engine;
        if (current != null) return current;
        if (ctx == null) return null;
        synchronized (engineLock) {
            if (engine == null) {
                NativeDownloadEngine created = NativeDownloadEngine.getInstance(ctx.getApplicationContext());
                if (!destroyed) {
                    created.addListener(this);
                }
                engine = created;
            }
            return engine;
        }
    }

    private NativeDownloadEngine getEngine() {
        NativeDownloadEngine current = engine;
        if (current != null) return current;
        Context ctx = getContext();
        return ctx != null ? ensureEngineInitialized(ctx) : null;
    }

    // ─────────────────────────────────────────────────────────────
    //  Phase 3: 100% Native Episode Download Engine API
    // ─────────────────────────────────────────────────────────────

    @PluginMethod
    public void startNativeDownload(PluginCall call) {
        if (getContext() == null) {
            call.reject("Android context unavailable.");
            return;
        }
        if (!hasLegacyStoragePermission()) {
            requestPermissionForAlias(STORAGE_PERMISSION_ALIAS, call, "startNativeDownloadPermsCallback");
            return;
        }
        executeStartNativeDownload(call);
    }

    @PermissionCallback
    private void startNativeDownloadPermsCallback(PluginCall call) {
        if (call == null) return;
        if (hasLegacyStoragePermission()) {
            executeStartNativeDownload(call);
        } else {
            call.reject(STORAGE_PERMISSION_DENIED_MESSAGE);
        }
    }

    private void executeStartNativeDownload(PluginCall call) {
        final Context ctx = getContext();
        if (ctx == null) {
            call.reject("Android context unavailable.");
            return;
        }
        final DownloadCheckpointStore.JobRecord rec = new DownloadCheckpointStore.JobRecord();
        try {
            String requestedId = call.getString("jobId", "");
            rec.jobId = (requestedId != null && !requestedId.trim().isEmpty())
                ? requestedId.trim()
                : "native-" + UUID.randomUUID().toString();
            rec.title = call.getString("title", "Zenkai Episode");
            rec.ep = call.getInt("ep", 1);
            rec.lang = call.getString("lang", "sub");
            rec.routePath = call.getString("routePath", null);
            rec.filename = DownloadUrlValidator.sanitizeFilename(
                call.getString("filename", "zenkai-episode.mp4"),
                "zenkai-episode.mp4"
            );
            rec.mimeType = DownloadUrlValidator.sanitizeMimeType(
                call.getString("mimeType", "video/mp4")
            );
            rec.mediaUrl = call.getString("mediaUrl", null);
            rec.playlistUrl = call.getString("playlistUrl", null);
            rec.activeUrl = call.getString("url", null);
            rec.sourceId = call.getString("sourceId", null);
            rec.quality = call.getInt("quality", 0);
            rec.maxHeight = call.getInt("maxHeight", 1080);
            Double clipStart = call.getDouble("clipStartSec", -1.0);
            Double clipEnd = call.getDouble("clipEndSec", -1.0);
            rec.clipStartSec = clipStart != null ? clipStart : -1.0;
            rec.clipEndSec = clipEnd != null ? clipEnd : -1.0;
            rec.subtitleUrl = call.getString("subtitleUrl", null);
            rec.speedMode = call.getString("speedMode", "balanced");
            rec.apiBaseUrl = call.getString("apiBaseUrl", null);
            rec.malId = call.getInt("malId", 0);
            rec.aniListId = call.getInt("aniListId", 0);

            JSObject headersObj = call.getObject("headers");
            if (headersObj != null) {
                Iterator<String> keys = headersObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    String v = headersObj.optString(k, "");
                    if (!v.isEmpty()) rec.headers.put(k, v);
                }
            }

            JSArray backupsArr = call.getArray("backups");
            if (backupsArr != null) {
                for (int i = 0; i < backupsArr.length(); i++) {
                    JSONObject b = backupsArr.optJSONObject(i);
                    if (b != null) {
                        String bPlaylist = b.optString("playlist", "");
                        if (DownloadUrlValidator.isSafePublicHttpsUrl(bUrlOrEmpty(bPlaylist))) {
                            rec.backups.add(
                                new DownloadCheckpointStore.BackupSource(
                                    b.optString("sourceId", ""),
                                    b.optString("label", ""),
                                    bPlaylist.trim()
                                )
                            );
                        }
                    }
                }
            }
        } catch (Exception e) {
            call.reject(e.getMessage() != null ? e.getMessage() : "Could not start native download.");
            return;
        }

        final Context appCtx = ctx.getApplicationContext();
        IO_EXECUTOR.execute(() -> {
            try {
                NativeDownloadEngine eng = ensureEngineInitialized(appCtx);
                if (eng == null) {
                    call.reject("Native download engine unavailable.");
                    return;
                }
                DownloadCheckpointStore.JobRecord started = eng.startDownload(rec);
                call.resolve(serializeRecord(started));
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "Could not start native download.");
            }
        });
    }

    @PluginMethod
    public void pauseDownload(PluginCall call) {
        final String jobId = call.getString("jobId", "");
        if (jobId == null || jobId.isEmpty()) {
            call.reject("Missing jobId.");
            return;
        }
        final Context ctx = getContext();
        final Context appCtx = ctx != null ? ctx.getApplicationContext() : null;
        IO_EXECUTOR.execute(() -> {
            NativeDownloadEngine eng = ensureEngineInitialized(appCtx);
            boolean ok = eng != null && eng.pauseDownload(jobId, "Paused by user");
            JSObject ret = new JSObject();
            ret.put("ok", ok);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void resumeDownload(PluginCall call) {
        final String jobId = call.getString("jobId", "");
        if (jobId == null || jobId.isEmpty()) {
            call.reject("Missing jobId.");
            return;
        }
        final Context ctx = getContext();
        final Context appCtx = ctx != null ? ctx.getApplicationContext() : null;
        IO_EXECUTOR.execute(() -> {
            NativeDownloadEngine eng = ensureEngineInitialized(appCtx);
            boolean ok = eng != null && eng.resumeDownload(jobId);
            JSObject ret = new JSObject();
            ret.put("ok", ok);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        final String jobId = call.getString("jobId", "");
        if (jobId == null || jobId.isEmpty()) {
            call.reject("Missing jobId.");
            return;
        }
        final Context ctx = getContext();
        final Context appCtx = ctx != null ? ctx.getApplicationContext() : null;
        IO_EXECUTOR.execute(() -> {
            NativeDownloadEngine eng = ensureEngineInitialized(appCtx);
            boolean ok = eng != null && eng.cancelDownload(jobId);
            JSObject ret = new JSObject();
            ret.put("ok", ok);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void getDownloadStatus(PluginCall call) {
        final String jobId = call.getString("jobId", "");
        if (jobId == null || jobId.isEmpty()) {
            call.reject("Missing jobId.");
            return;
        }
        final Context ctx = getContext();
        final Context appCtx = ctx != null ? ctx.getApplicationContext() : null;
        IO_EXECUTOR.execute(() -> {
            NativeDownloadEngine eng = ensureEngineInitialized(appCtx);
            DownloadCheckpointStore.JobRecord rec = eng != null ? eng.getJobRecord(jobId) : null;
            JSObject ret = new JSObject();
            if (rec != null) {
                ret.put("found", true);
                ret.put("job", serializeRecord(rec));
            } else {
                ret.put("found", false);
            }
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void listDownloads(PluginCall call) {
        final Context ctx = getContext();
        final Context appCtx = ctx != null ? ctx.getApplicationContext() : null;
        IO_EXECUTOR.execute(() -> {
            NativeDownloadEngine eng = ensureEngineInitialized(appCtx);
            JSArray arr = new JSArray();
            if (eng != null) {
                List<DownloadCheckpointStore.JobRecord> list = eng.listJobs();
                for (DownloadCheckpointStore.JobRecord rec : list) {
                    arr.put(serializeRecord(rec));
                }
            }
            JSObject ret = new JSObject();
            ret.put("downloads", arr);
            call.resolve(ret);
        });
    }

    private static JSObject serializeRecord(DownloadCheckpointStore.JobRecord rec) {
        JSObject obj = new JSObject();
        obj.put("jobId", rec.jobId);
        obj.put("title", rec.title);
        obj.put("ep", rec.ep);
        obj.put("lang", rec.lang);
        if (rec.routePath != null) obj.put("routePath", rec.routePath);
        obj.put("filename", rec.filename);
        obj.put("stage", rec.stage);
        if (rec.pauseReason != null) obj.put("pauseReason", rec.pauseReason);
        obj.put("percent", rec.percent);
        obj.put("done", rec.completedCount);
        obj.put("total", rec.totalUnits);
        obj.put("bytes", rec.bytesDownloaded);
        obj.put("totalBytes", rec.totalBytes);
        obj.put("speed", rec.speedBytesPerSec > 0 ? rec.speedBytesPerSec : JSONObject.NULL);
        obj.put("eta", rec.etaSeconds >= 0 ? rec.etaSeconds : JSONObject.NULL);
        obj.put("quality", rec.quality > 0 ? rec.quality : JSONObject.NULL);
        if (rec.outputUri != null) obj.put("uri", rec.outputUri);
        if (rec.errorMessage != null) obj.put("error", rec.errorMessage);
        obj.put("updatedAt", rec.updatedAt);
        return obj;
    }

    // ─────────────────────────────────────────────────────────────
    //  Legacy / Small-Asset APIs (DownloadManager & saveBlobNative)
    // ─────────────────────────────────────────────────────────────

    @PluginMethod
    public void downloadUrl(PluginCall call) {
        String rawUrl = call.getString("url", "");
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            call.reject("Download URL is required.");
            return;
        }
        Uri uri;
        try {
            uri = Uri.parse(rawUrl.trim());
        } catch (Exception e) {
            call.reject("Invalid download URL.");
            return;
        }
        if (!DownloadUrlValidator.isSafePublicHttpsUri(uri)) {
            call.reject("Only public HTTPS download URLs are permitted.");
            return;
        }
        if (getContext() == null) {
            call.reject("Android context unavailable.");
            return;
        }
        if (!hasLegacyStoragePermission()) {
            requestPermissionForAlias(STORAGE_PERMISSION_ALIAS, call, "downloadUrlPermsCallback");
            return;
        }
        executeDownloadUrl(call);
    }

    @PermissionCallback
    private void downloadUrlPermsCallback(PluginCall call) {
        if (call == null) return;
        if (hasLegacyStoragePermission()) {
            executeDownloadUrl(call);
        } else {
            call.reject(STORAGE_PERMISSION_DENIED_MESSAGE);
        }
    }

    private void executeDownloadUrl(PluginCall call) {
        String rawUrl = call.getString("url", "");
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            call.reject("Download URL is required.");
            return;
        }
        Uri uri;
        try {
            uri = Uri.parse(rawUrl.trim());
        } catch (Exception e) {
            call.reject("Invalid download URL.");
            return;
        }
        if (!DownloadUrlValidator.isSafePublicHttpsUri(uri)) {
            call.reject("Only public HTTPS download URLs are permitted.");
            return;
        }

        String mimeType = call.getString("mimeType", null);
        String requestedName = call.getString("filename", null);
        String guessed = URLUtil.guessFileName(rawUrl, null, mimeType);
        String filename = DownloadUrlValidator.sanitizeFilename(
            requestedName != null && !requestedName.trim().isEmpty() ? requestedName : guessed,
            "zenkai-download.mp4"
        );

        try {
            Context ctx = getContext();
            if (ctx == null) {
                call.reject("Android context unavailable.");
                return;
            }
            DownloadManager dm = (DownloadManager) ctx.getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) {
                call.reject("Android DownloadManager is unavailable.");
                return;
            }
            DownloadManager.Request req = new DownloadManager.Request(uri);
            if (mimeType != null && !mimeType.trim().isEmpty()) {
                req.setMimeType(mimeType.trim());
            }
            req.setTitle(filename);
            req.setDescription("Downloading via Zenkai");
            req.setAllowedOverMetered(true);
            req.setAllowedOverRoaming(true);
            req.setNotificationVisibility(
                DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
            );
            req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);
            long downloadId = dm.enqueue(req);

            showToast("Downloading " + filename);
            JSObject result = new JSObject();
            result.put("status", "queued");
            result.put("downloadId", downloadId);
            result.put("filename", filename);
            call.resolve(result);
        } catch (SecurityException e) {
            call.reject(STORAGE_PERMISSION_DENIED_MESSAGE);
        } catch (Exception e) {
            call.reject("Could not start Android download: " + e.getMessage());
        }
    }

    @PluginMethod
    public void beginFile(PluginCall call) {
        if (getContext() == null) {
            call.reject("Android context unavailable.");
            return;
        }
        if (!hasLegacyStoragePermission()) {
            requestPermissionForAlias(STORAGE_PERMISSION_ALIAS, call, "beginFilePermsCallback");
            return;
        }
        executeBeginFile(call);
    }

    @PermissionCallback
    private void beginFilePermsCallback(PluginCall call) {
        if (call == null) return;
        if (hasLegacyStoragePermission()) {
            executeBeginFile(call);
        } else {
            call.reject(STORAGE_PERMISSION_DENIED_MESSAGE);
        }
    }

    private void executeBeginFile(PluginCall call) {
        final String requestedName = call.getString("filename", "zenkai-file.bin");
        final String mimeType = DownloadUrlValidator.sanitizeMimeType(
            call.getString("mimeType", "application/octet-stream")
        );
        final String filename = DownloadUrlValidator.sanitizeFilename(requestedName, "zenkai-file.bin");

        IO_EXECUTOR.execute(() -> {
            try {
                Context ctx = getContext();
                if (ctx == null) {
                    call.reject("Android context unavailable.");
                    return;
                }
                if (!DownloadUrlValidator.hasEnoughStorage(ctx, 4L * 1024L * 1024L)) {
                    call.reject("Not enough free storage space to save file.");
                    return;
                }
                String sessionId = UUID.randomUUID().toString();
                ActiveWrite write;

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = ctx.getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                    values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    values.put(MediaStore.Downloads.IS_PENDING, 1);

                    Uri itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (itemUri == null) {
                        call.reject("Could not create file in Android Downloads.");
                        return;
                    }
                    OutputStream rawOut = resolver.openOutputStream(itemUri, "w");
                    if (rawOut == null) {
                        resolver.delete(itemUri, null, null);
                        call.reject("Could not open output stream for Downloads file.");
                        return;
                    }
                    OutputStream out = new BufferedOutputStream(rawOut, WRITE_BUFFER_BYTES);
                    write = new ActiveWrite(filename, mimeType, out, itemUri, null);
                } else {
                    File downloadsDir = Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_DOWNLOADS
                    );
                    if (!downloadsDir.exists() && !downloadsDir.mkdirs()) {
                        call.reject("Could not access Downloads directory.");
                        return;
                    }
                    File target = resolveUniqueLegacyFile(downloadsDir, filename);
                    String canonicalDir = downloadsDir.getCanonicalPath() + File.separator;
                    String canonicalTarget = target.getCanonicalPath();
                    if (!canonicalTarget.startsWith(canonicalDir)) {
                        call.reject("Refused file path outside Downloads directory.");
                        return;
                    }
                    OutputStream out = new BufferedOutputStream(
                        new FileOutputStream(target),
                        WRITE_BUFFER_BYTES
                    );
                    write = new ActiveWrite(target.getName(), mimeType, out, null, target);
                }

                sessions.put(sessionId, write);
                JSObject result = new JSObject();
                result.put("sessionId", sessionId);
                result.put("filename", write.filename);
                call.resolve(result);
            } catch (SecurityException e) {
                call.reject(STORAGE_PERMISSION_DENIED_MESSAGE);
            } catch (Exception e) {
                call.reject("Could not prepare file in Downloads: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void appendChunk(PluginCall call) {
        final String sessionId = call.getString("sessionId", "");
        final String base64Chunk = call.getString("chunk", "");
        if (sessionId == null || sessionId.isEmpty()) {
            call.reject("Missing sessionId.");
            return;
        }
        final ActiveWrite write = sessions.get(sessionId);
        if (write == null) {
            call.reject("Download session not found.");
            return;
        }

        final byte[] decoded;
        try {
            decoded = Base64.decode(base64Chunk != null ? base64Chunk : "", Base64.DEFAULT);
        } catch (IllegalArgumentException badBase64) {
            cleanupSession(sessionId, true);
            call.reject("Invalid chunk encoding: " + badBase64.getMessage());
            return;
        }

        IO_EXECUTOR.execute(() -> {
            try {
                Context ctx = getContext();
                if (ctx != null && !DownloadUrlValidator.hasEnoughStorage(ctx, decoded.length)) {
                    cleanupSession(sessionId, true);
                    call.reject("Not enough free storage space to continue saving file.");
                    return;
                }
                if (decoded.length > 0) {
                    write.stream.write(decoded);
                    write.bytesWritten += decoded.length;
                }
                JSObject result = new JSObject();
                result.put("writtenBytes", write.bytesWritten);
                call.resolve(result);
            } catch (Exception e) {
                cleanupSession(sessionId, true);
                call.reject("Failed writing download chunk: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void finishFile(PluginCall call) {
        final String sessionId = call.getString("sessionId", "");
        if (sessionId == null || sessionId.isEmpty()) {
            call.reject("Missing sessionId.");
            return;
        }
        final ActiveWrite write = sessions.remove(sessionId);
        if (write == null) {
            call.reject("Download session not found.");
            return;
        }

        IO_EXECUTOR.execute(() -> {
            try {
                write.stream.flush();
                write.stream.close();

                String uriString = "";
                Context ctx = getContext();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && write.mediaStoreUri != null) {
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.Downloads.IS_PENDING, 0);
                    ctx.getContentResolver().update(write.mediaStoreUri, done, null, null);
                    uriString = write.mediaStoreUri.toString();
                } else if (write.legacyFile != null) {
                    uriString = Uri.fromFile(write.legacyFile).toString();
                    MediaScannerConnection.scanFile(
                        ctx,
                        new String[] { write.legacyFile.getAbsolutePath() },
                        new String[] { write.mimeType },
                        null
                    );
                }

                showToast("Saved " + write.filename + " to Downloads");
                JSObject result = new JSObject();
                result.put("saved", true);
                result.put("filename", write.filename);
                result.put("uri", uriString);
                call.resolve(result);
            } catch (Exception e) {
                deletePartial(write);
                call.reject("Failed finalizing downloaded file: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void abortFile(PluginCall call) {
        final String sessionId = call.getString("sessionId", "");
        IO_EXECUTOR.execute(() -> {
            if (sessionId != null && !sessionId.isEmpty()) {
                cleanupSession(sessionId, true);
            }
            call.resolve();
        });
    }

    /**
     * Intentionally detaches only the plugin's WebView event listener when the
     * Activity/WebView is destroyed — active native episode downloads continue
     * running in `NativeDownloadEngine` + `ZenkaiDownloadService` and can be
     * reconnected on reopen via `listDownloads` / `getDownloadStatus`.
     */
    @Override
    protected void handleOnDestroy() {
        synchronized (engineLock) {
            destroyed = true;
            if (engine != null) {
                engine.removeListener(this);
            }
        }
        // Only clean up unfinished synchronous WebView blob write sessions
        for (String id : sessions.keySet()) {
            cleanupSession(id, true);
        }
        super.handleOnDestroy();
    }

    private void cleanupSession(String sessionId, boolean deleteFile) {
        ActiveWrite write = sessions.remove(sessionId);
        if (write == null) return;
        try {
            write.stream.close();
        } catch (IOException ignored) {
            /* ignore close errors */
        }
        if (deleteFile) {
            deletePartial(write);
        }
    }

    private void deletePartial(ActiveWrite write) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && write.mediaStoreUri != null) {
                getContext().getContentResolver().delete(write.mediaStoreUri, null, null);
            } else if (write.legacyFile != null && write.legacyFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                write.legacyFile.delete();
            }
        } catch (Exception ignored) {
            /* ignore cleanup failures */
        }
    }

    private static File resolveUniqueLegacyFile(File dir, String filename) {
        File candidate = new File(dir, filename);
        if (!candidate.exists()) return candidate;
        int dot = filename.lastIndexOf('.');
        String stem = dot > 0 ? filename.substring(0, dot) : filename;
        String ext = dot > 0 ? filename.substring(dot) : "";
        for (int i = 1; i <= 999; i++) {
            File next = new File(dir, stem + " (" + i + ")" + ext);
            if (!next.exists()) return next;
        }
        return new File(dir, stem + "-" + System.currentTimeMillis() + ext);
    }

    private static String bUrlOrEmpty(String raw) {
        return raw != null ? raw.trim() : "";
    }

    private void showToast(String message) {
        MAIN_HANDLER.post(() -> {
            try {
                Toast.makeText(getContext(), message, Toast.LENGTH_SHORT).show();
            } catch (Exception ignored) {
                /* ignore if context unavailable */
            }
        });
    }
}
