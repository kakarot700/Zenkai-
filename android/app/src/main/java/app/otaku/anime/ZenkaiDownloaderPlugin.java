package app.otaku.anime;

import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.URLUtil;
import android.widget.Toast;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Android download engine for Zenkai:
 *  - `downloadUrl`: Enqueues remote HTTPS media (server MP4, VTT, M4A) into
 *    Android's system DownloadManager with a visible notification.
 *  - `beginFile` / `appendChunk` / `finishFile` / `abortFile`: Streams large
 *    client-assembled MP4 blobs and media files directly into Android's public
 *    Downloads folder via MediaStore (API 29+) or public Downloads directory
 *    (API 24-28), avoiding WebView `blob:` URL limitations and OOM crashes.
 */
@CapacitorPlugin(name = "ZenkaiDownloader")
public class ZenkaiDownloaderPlugin extends Plugin {

    private static final long MAX_FILE_BYTES = 512L * 1024L * 1024L; // 512 MB cap per file
    private static final int WRITE_BUFFER_BYTES = 256 * 1024; // 256 KB buffered writes for fast flash I/O
    private static final ExecutorService IO_EXECUTOR = Executors.newSingleThreadExecutor();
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
        if (!isSafePublicHttpsUri(uri)) {
            call.reject("Only public HTTPS download URLs are permitted.");
            return;
        }

        String mimeType = call.getString("mimeType", null);
        String requestedName = call.getString("filename", null);
        String guessed = URLUtil.guessFileName(rawUrl, null, mimeType);
        String filename = sanitizeFilename(
            requestedName != null && !requestedName.trim().isEmpty() ? requestedName : guessed,
            "zenkai-download.mp4"
        );

        try {
            Context ctx = getContext();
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
        } catch (Exception e) {
            call.reject("Could not start Android download: " + e.getMessage());
        }
    }

    @PluginMethod
    public void beginFile(PluginCall call) {
        final String requestedName = call.getString("filename", "zenkai-episode.mp4");
        final String mimeType = sanitizeMimeType(call.getString("mimeType", "application/octet-stream"));
        final String filename = sanitizeFilename(requestedName, "zenkai-episode.mp4");

        IO_EXECUTOR.execute(() -> {
            try {
                Context ctx = getContext();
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

        // Decode Base64 on the Capacitor plugin worker thread before entering
        // the sequential disk writer so chunk N+1 decodes while chunk N writes.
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
                if (write.bytesWritten + decoded.length > MAX_FILE_BYTES) {
                    cleanupSession(sessionId, true);
                    call.reject("File exceeds maximum allowed download size.");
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

    @Override
    protected void handleOnDestroy() {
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

    private static boolean isSafePublicHttpsUri(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        if (!"https".equalsIgnoreCase(scheme)) return false;
        String host = uri.getHost();
        if (host == null || host.trim().isEmpty()) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        if (
            "localhost".equals(lower) ||
            lower.endsWith(".localhost") ||
            "127.0.0.1".equals(lower) ||
            "::1".equals(lower) ||
            "0.0.0.0".equals(lower) ||
            lower.startsWith("10.") ||
            lower.startsWith("192.168.") ||
            lower.startsWith("169.254.")
        ) {
            return false;
        }
        return lower.contains(".");
    }

    private static String sanitizeFilename(String raw, String fallback) {
        if (raw == null) return fallback;
        String cleaned = raw
            .replace('\\', '/')
            .replaceAll("^.*/", "")
            .replaceAll("\\.\\.+", ".")
            .replaceAll("[<>:\"/\\\\|?*\\x00-\\x1f]+", " ")
            .replaceAll("\\s+", " ")
            .trim()
            .replaceAll("^[. ]+|[. ]+$", "");
        if (cleaned.length() > 140) {
            cleaned = cleaned.substring(0, 140).trim();
        }
        return cleaned.isEmpty() ? fallback : cleaned;
    }

    private static String sanitizeMimeType(String raw) {
        if (raw == null) return "application/octet-stream";
        String cleaned = raw.split(";")[0].trim();
        if (cleaned.matches("^[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+$")) {
            return cleaned;
        }
        return "application/octet-stream";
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
