package app.otaku.anime.download;

import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Resolves CDN-specific Referer, Origin, and User-Agent headers for direct
 * native OkHttp downloads (bypassing `/api/media` on Android), mirroring the
 * server-side rules in `api/media.ts` and keeping `/api/media` only as a
 * last-resort fallback.
 */
public final class CdnHeaderResolver {

    public static final String USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

    private CdnHeaderResolver() {}

    public static String refererFor(String urlString) {
        if (urlString == null || urlString.isEmpty()) {
            return "https://megaplay.buzz/";
        }
        URI uri;
        try {
            uri = URI.create(urlString);
        } catch (Exception e) {
            return "https://megaplay.buzz/";
        }
        String host = uri.getHost();
        if (host == null) return "https://megaplay.buzz/";
        String lower = host.toLowerCase(Locale.ROOT);

        if (matchesDomain(lower, "megaplay.buzz", "megaplay.su", "megaplay.xyz", "megaplay.com",
                "megavid.buzz", "megavid.su", "megavid.xyz", "megavid.com")) {
            return "https://" + host + "/";
        }
        if (matchesDomain(lower, "megavid.se")) {
            return "https://megavid.buzz/";
        }
        if (matchesDomain(lower, "zokoanime.video", "dramahot.top", "drama1.cfd")) {
            return "https://zokoanime.video/";
        }
        if (matchesDomain(lower, "xxiku.com")) {
            return "https://player.xxiku.com/";
        }
        if (matchesDomain(lower, "kuroko.cc", "sssrr.org")) {
            return "https://kuroko.cc/";
        }
        if (matchesDomain(lower, "vidhawk.buzz")) {
            return "https://vidhawk.buzz/";
        }
        if (matchesDomain(lower, "tryembed.us.cc")) {
            return "https://tryembed.us.cc/";
        }
        if (matchesDomain(lower, "babastream.top")) {
            return "https://babastream.top/";
        }
        if (matchesDomain(lower, "aniembed.se")) {
            return "https://aniembed.se/";
        }
        if (matchesDomain(lower, "vidnest.fun")) {
            return "https://vidnest.fun/";
        }
        if (matchesDomain(lower, "vidy.st")) {
            return "https://www.vidy.st/";
        }
        if (matchesDomain(lower, "mysubsplay.com")) {
            return "https://megaplay.buzz/";
        }
        return "https://megaplay.buzz/";
    }

    public static Map<String, String> buildCdnHeaders(String targetUrl, Map<String, String> customHeaders) {
        Map<String, String> headers = new LinkedHashMap<>();
        String referer = refererFor(targetUrl);
        String origin = extractOrigin(referer);
        headers.put("User-Agent", USER_AGENT);
        headers.put("Referer", referer);
        if (origin != null) {
            headers.put("Origin", origin);
        }
        headers.put("Accept", "*/*");
        if (customHeaders != null) {
            for (Map.Entry<String, String> entry : customHeaders.entrySet()) {
                if (entry.getKey() != null && entry.getValue() != null) {
                    headers.put(entry.getKey(), entry.getValue());
                }
            }
        }
        return headers;
    }

    public static Map<String, String> buildPlainHeaders() {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("User-Agent", USER_AGENT);
        headers.put("Accept", "*/*");
        headers.put("Accept-Language", "en-US,en;q=0.9");
        return headers;
    }

    public static String buildRelayFallbackUrl(String apiBaseUrl, String targetUrl) {
        if (apiBaseUrl == null || apiBaseUrl.trim().isEmpty()) return null;
        if (targetUrl == null || targetUrl.trim().isEmpty()) return null;
        String base = apiBaseUrl.trim();
        while (base.endsWith("/")) {
            base = base.substring(0, base.length() - 1);
        }
        if (!DownloadUrlValidator.isSafePublicHttpsUrl(base)) {
            return null;
        }
        try {
            String encoded = URLEncoder.encode(targetUrl.trim(), StandardCharsets.UTF_8.name());
            return base + "/api/media?u=" + encoded;
        } catch (Exception e) {
            return null;
        }
    }

    private static boolean matchesDomain(String host, String... domains) {
        for (String domain : domains) {
            if (host.equals(domain) || host.endsWith("." + domain)) {
                return true;
            }
        }
        return false;
    }

    private static String extractOrigin(String url) {
        try {
            URI u = URI.create(url);
            if (u.getScheme() == null || u.getHost() == null) return null;
            int port = u.getPort();
            return port > 0
                ? u.getScheme() + "://" + u.getHost() + ":" + port
                : u.getScheme() + "://" + u.getHost();
        } catch (Exception e) {
            return null;
        }
    }
}
