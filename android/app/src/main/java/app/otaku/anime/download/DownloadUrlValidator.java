package app.otaku.anime.download;

import android.content.Context;
import android.net.Uri;
import android.os.Environment;
import android.os.StatFs;

import java.io.File;
import java.net.URI;
import java.util.Locale;

/**
 * URL, filename, MIME-type, and storage capacity validation for the native
 * Android download engine. Rejects non-HTTPS schemes and private/loopback
 * hosts to prevent SSRF or local-network probing.
 */
public final class DownloadUrlValidator {

    /** Minimum headroom reserved on internal/external storage before starting a download (64 MB). */
    public static final long MIN_FREE_STORAGE_BYTES = 64L * 1024L * 1024L;

    private DownloadUrlValidator() {}

    public static boolean isSafePublicHttpsUri(Uri uri) {
        if (uri == null) return false;
        return isSafePublicHttpsUrl(uri.toString());
    }

    public static boolean isSafePublicHttpsUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        URI parsed;
        try {
            parsed = URI.create(rawUrl.trim());
        } catch (Exception e) {
            return false;
        }
        String scheme = parsed.getScheme();
        if (!"https".equalsIgnoreCase(scheme)) return false;

        String host = parsed.getHost();
        if (host == null || host.trim().isEmpty()) return false;

        String lower = host.toLowerCase(Locale.ROOT);
        if (lower.startsWith("[") && lower.endsWith("]")) {
            lower = lower.substring(1, lower.length() - 1);
        }

        if (isPrivateOrLocalHost(lower)) {
            return false;
        }
        return lower.contains(".");
    }

    private static boolean isPrivateOrLocalHost(String lower) {
        if (
            "localhost".equals(lower) ||
            lower.endsWith(".localhost") ||
            lower.endsWith(".local") ||
            lower.endsWith(".internal") ||
            "127.0.0.1".equals(lower) ||
            lower.startsWith("127.") ||
            "0.0.0.0".equals(lower) ||
            lower.startsWith("0.") ||
            lower.startsWith("10.") ||
            lower.startsWith("192.168.") ||
            lower.startsWith("169.254.")
        ) {
            return true;
        }
        // IPv6 loopback, ULA (fc00::/7), and link-local (fe80::/10) literals only
        if (lower.contains(":") && (
            "::1".equals(lower) ||
            "0:0:0:0:0:0:0:1".equals(lower) ||
            lower.startsWith("fc") ||
            lower.startsWith("fd") ||
            lower.startsWith("fe80:")
        )) {
            return true;
        }
        // RFC 1918 172.16.0.0/12
        if (lower.startsWith("172.")) {
            String[] parts = lower.split("\\.");
            if (parts.length == 4) {
                try {
                    int second = Integer.parseInt(parts[1]);
                    if (second >= 16 && second <= 31) {
                        return true;
                    }
                } catch (NumberFormatException ignored) {
                    /* fall through */
                }
            }
        }
        return false;
    }

    public static String sanitizeFilename(String raw, String fallback) {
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

    public static String sanitizeMimeType(String raw) {
        if (raw == null) return "application/octet-stream";
        String cleaned = raw.split(";")[0].trim();
        if (cleaned.matches("^[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+$")) {
            return cleaned;
        }
        return "application/octet-stream";
    }

    public static long getAvailableBytes(File dir) {
        if (dir == null) return -1L;
        try {
            File target = dir;
            while (target != null && !target.exists()) {
                target = target.getParentFile();
            }
            if (target == null) return -1L;
            StatFs statFs = new StatFs(target.getAbsolutePath());
            return statFs.getAvailableBytes();
        } catch (Exception e) {
            return -1L;
        }
    }

    public static boolean hasEnoughStorage(Context context, long requiredBytes) {
        if (context == null) return true;
        long needed = Math.max(MIN_FREE_STORAGE_BYTES, requiredBytes + MIN_FREE_STORAGE_BYTES);

        long internalAvail = getAvailableBytes(context.getFilesDir());
        if (internalAvail >= 0 && internalAvail < needed) {
            return false;
        }

        File externalDownloads = Environment.getExternalStoragePublicDirectory(
            Environment.DIRECTORY_DOWNLOADS
        );
        long externalAvail = getAvailableBytes(externalDownloads);
        if (externalAvail >= 0 && externalAvail < needed) {
            return false;
        }
        return true;
    }
}
