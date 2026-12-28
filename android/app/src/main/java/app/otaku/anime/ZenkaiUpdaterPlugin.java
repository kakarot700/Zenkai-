package app.otaku.anime;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Process;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native non-Play-Store APK updater for Zenkai.
 *
 * Checks installed version metadata, verifies "Install unknown apps" permission
 * on Android 8+, streams signed HTTPS APK releases into app-private cache with
 * live progress events, validates APK magic bytes, and launches Android's
 * system Package Installer via FileProvider.
 */
@CapacitorPlugin(name = "ZenkaiUpdater")
public class ZenkaiUpdaterPlugin extends Plugin {

    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final long MAX_APK_BYTES = 250L * 1024L * 1024L;

    private static final Set<String> ALLOWED_UPDATE_HOSTS = new HashSet<>(Arrays.asList(
        "zenkai.devs.surf",
        "zenkai-roan.vercel.app",
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "raw.githubusercontent.com"
    ));

    private final Object executorLock = new Object();
    private volatile ExecutorService executor;
    private volatile boolean downloadInProgress = false;

    private ExecutorService getExecutor() {
        ExecutorService current = executor;
        if (current != null && !current.isShutdown()) {
            return current;
        }
        synchronized (executorLock) {
            if (executor == null || executor.isShutdown()) {
                executor = Executors.newSingleThreadExecutor(runnable -> {
                    Thread t = new Thread(() -> {
                        try {
                            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND);
                        } catch (Throwable ignored) {
                            /* ignore in non-Android JVM environments */
                        }
                        runnable.run();
                    }, "ZenkaiApkUpdater");
                    t.setDaemon(true);
                    return t;
                });
            }
            return executor;
        }
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (executorLock) {
            if (executor != null) {
                executor.shutdownNow();
                executor = null;
            }
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void getAppVersion(PluginCall call) {
        try {
            Context ctx = getContext();
            PackageInfo info = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;

            JSObject ret = new JSObject();
            ret.put("versionName", info.versionName != null ? info.versionName : "1.0.0");
            ret.put("versionCode", versionCode);
            ret.put("packageName", ctx.getPackageName());
            ret.put("apiLevel", Build.VERSION.SDK_INT);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Unable to read installed app version.", e);
        }
    }

    @PluginMethod
    public void canInstallPackages(PluginCall call) {
        boolean allowed = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            allowed = getContext().getPackageManager().canRequestPackageInstalls();
        }
        JSObject ret = new JSObject();
        ret.put("allowed", allowed);
        call.resolve(ret);
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + getContext().getPackageName())
            );
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        }
        call.resolve();
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        final String rawUrl = call.getString("url", "");
        if (!isAllowedApkUrl(rawUrl)) {
            call.reject("Update URL must be a trusted HTTPS release link.");
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            && !getContext().getPackageManager().canRequestPackageInstalls()) {
            Intent permIntent = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + getContext().getPackageName())
            );
            permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(permIntent);

            JSObject res = new JSObject();
            res.put("status", "permission_required");
            call.resolve(res);
            return;
        }

        if (downloadInProgress) {
            call.reject("An update download is already in progress.");
            return;
        }

        downloadInProgress = true;
        try {
            getExecutor().execute(() -> {
                try {
                    File apkFile = downloadApkToCache(rawUrl);
                    if (!isValidApkZip(apkFile)) {
                        //noinspection ResultOfMethodCallIgnored
                        apkFile.delete();
                        emitProgress("error", 0, 0, 0);
                        call.reject("Downloaded file is not a valid Android APK package.");
                        return;
                    }

                    emitProgress("installing", 100, apkFile.length(), apkFile.length());
                    launchPackageInstaller(apkFile);

                    JSObject res = new JSObject();
                    res.put("status", "installing");
                    res.put("bytes", apkFile.length());
                    call.resolve(res);
                } catch (Exception e) {
                    emitProgress("error", 0, 0, 0);
                    call.reject("Failed to download update APK: " + e.getMessage(), e);
                } catch (Throwable t) {
                    emitProgress("error", 0, 0, 0);
                    String detail = t.getMessage() != null && !t.getMessage().isEmpty()
                        ? t.getMessage()
                        : t.getClass().getSimpleName();
                    call.reject("Unexpected error while downloading update APK: " + detail);
                } finally {
                    downloadInProgress = false;
                }
            });
        } catch (RuntimeException e) {
            downloadInProgress = false;
            emitProgress("error", 0, 0, 0);
            call.reject("Could not start update download: " + e.getMessage(), e);
        }
    }

    private boolean isAllowedApkUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        Uri uri = Uri.parse(rawUrl.trim());
        if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        if (ALLOWED_UPDATE_HOSTS.contains(lower)) return true;
        for (String allowed : ALLOWED_UPDATE_HOSTS) {
            if (lower.endsWith("." + allowed)) return true;
        }
        String serverUrl = getBridge() != null ? getBridge().getServerUrl() : null;
        if (serverUrl != null && !serverUrl.isEmpty()) {
            Uri serverUri = Uri.parse(serverUrl);
            if (serverUri.getHost() != null
                && lower.equals(serverUri.getHost().toLowerCase(Locale.ROOT))) {
                return true;
            }
        }
        return false;
    }

    private File downloadApkToCache(String startUrl) throws IOException {
        Context ctx = getContext();
        File baseDir = ctx.getExternalCacheDir() != null ? ctx.getExternalCacheDir() : ctx.getCacheDir();
        File updateDir = new File(baseDir, "updates");
        if (!updateDir.exists() && !updateDir.mkdirs()) {
            throw new IOException("Unable to create update cache directory.");
        }
        File target = new File(updateDir, "zenkai-update.apk");
        File temp = new File(updateDir, "zenkai-update.apk.part");

        HttpURLConnection conn = openSafeConnection(startUrl);
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new IOException("Release server returned HTTP " + code);
            }
            long total = conn.getContentLengthLong();
            if (total > MAX_APK_BYTES) {
                throw new IOException("APK exceeds maximum allowed size.");
            }

            long downloaded = 0;
            int lastPercent = -1;
            emitProgress("downloading", 0, 0, total);

            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(temp)) {
                byte[] buffer = new byte[32 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                    downloaded += read;
                    if (downloaded > MAX_APK_BYTES) {
                        throw new IOException("APK download exceeded safety size cap.");
                    }
                    int pct = total > 0
                        ? (int) Math.min(99, Math.round((downloaded * 100.0) / total))
                        : 50;
                    if (pct != lastPercent) {
                        lastPercent = pct;
                        emitProgress("downloading", pct, downloaded, total);
                    }
                }
                out.flush();
            }

            if (target.exists()) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
            }
            if (!temp.renameTo(target)) {
                throw new IOException("Unable to finalize downloaded APK.");
            }
            return target;
        } finally {
            conn.disconnect();
        }
    }

    private HttpURLConnection openSafeConnection(String rawUrl) throws IOException {
        String current = rawUrl;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            URL url = new URL(current);
            if (!"https".equalsIgnoreCase(url.getProtocol())) {
                throw new IOException("Redirect left HTTPS.");
            }
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", "Zenkai-Android-Updater/2.0");
            conn.setRequestProperty("Accept", "application/vnd.android.package-archive,application/octet-stream,*/*");
            int status = conn.getResponseCode();
            if (status >= 300 && status < 400) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.isEmpty()) {
                    throw new IOException("Empty redirect location.");
                }
                URL next = new URL(url, location);
                if (!"https".equalsIgnoreCase(next.getProtocol())) {
                    throw new IOException("Insecure redirect target blocked.");
                }
                current = next.toString();
                continue;
            }
            return conn;
        }
        throw new IOException("Too many redirects while downloading APK.");
    }

    private boolean isValidApkZip(File file) {
        if (file == null || !file.exists() || file.length() < 1024) return false;
        byte[] header = new byte[4];
        try (FileInputStream fis = new FileInputStream(file)) {
            if (fis.read(header) != 4) return false;
            return header[0] == 0x50 && header[1] == 0x4B && header[2] == 0x03 && header[3] == 0x04;
        } catch (IOException e) {
            return false;
        }
    }

    private void launchPackageInstaller(File apkFile) {
        Context ctx = getContext();
        Uri apkUri = FileProvider.getUriForFile(
            ctx,
            ctx.getPackageName() + ".fileprovider",
            apkFile
        );
        Intent install = new Intent(Intent.ACTION_VIEW);
        install.setDataAndType(apkUri, "application/vnd.android.package-archive");
        install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(install);
    }

    private void emitProgress(String phase, int progress, long downloadedBytes, long totalBytes) {
        JSObject data = new JSObject();
        data.put("phase", phase);
        data.put("progress", progress);
        data.put("downloadedBytes", downloadedBytes);
        data.put("totalBytes", totalBytes);
        notifyListeners("updateProgress", data);
    }
}
