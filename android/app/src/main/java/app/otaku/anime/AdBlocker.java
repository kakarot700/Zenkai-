package app.otaku.anime;

import android.net.Uri;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Network-layer ad, popunder, redirect, and overlay-script firewall for the
 * native Android WebView.
 *
 * When a stream plays via Otaku's direct HLS engine, no third-party iframe
 * ever loads. When an episode must fall back to an embedded player, this
 * filter intercepts subresource requests before the WebView opens a socket
 * and returns an instant empty 204 response for known ad/popunder/tracker
 * networks while keeping video segments, HLS manifests, subtitles, and Otaku
 * app assets untouched.
 */
public final class AdBlocker {

    private static final Set<String> BLOCKED_DOMAINS = new HashSet<>(Arrays.asList(
        // Major popunder, redirect & clickjack ad networks used on video embeds
        "popads.net",
        "popcash.net",
        "propellerads.com",
        "propellerclick.com",
        "adsterra.com",
        "highperformanceformat.com",
        "effectivegatecpm.com",
        "profitablegatecpm.com",
        "topcreativeformat.com",
        "pl16826521.effectivegatecpm.com",
        "monetag.com",
        "alwingulla.com",
        "a-ads.com",
        "exoclick.com",
        "exosrv.com",
        "realsrv.com",
        "juicyads.com",
        "trafficjunky.net",
        "trafficstars.com",
        "clickadu.com",
        "hilltopads.net",
        "admaven.com",
        "ad-maven.com",
        "adskeeper.co.uk",
        "adskeeper.com",
        "mgid.com",
        "galaksion.com",
        "richpush.co",
        "evadav.com",
        "pushame.com",
        "pushwhy.com",
        "pushno.com",
        "pushub.net",
        "onclkds.com",
        "onclickads.net",
        "onclickalgo.com",
        "onclickperformance.com",
        "acscdn.com",
        "acint.net",
        "dtscout.com",
        "tsyndicate.com",
        "tsdtocl.com",
        "bidgear.com",
        "adspyglass.com",
        "betterbanners.org",
        "spotscenered.info",
        "syndication.realsrv.com",
        "pemsrv.com",
        "magsrv.com",
        "cdn.runative-syndicate.com",
        "runative-syndicate.com",
        "traffichunt.com",
        "ero-advertising.com",
        "bidvertiser.com",
        "revenuehits.com",
        "infolinks.com",
        "taboola.com",
        "outbrain.com",
        "revcontent.com",
        "zergnet.com",
        "pubmatic.com",
        "rubiconproject.com",
        "openx.net",
        "adnxs.com",
        "criteo.com",
        "criteo.net",
        "casalemedia.com",
        "indexww.com",
        "smartadserver.com",
        "sharethrough.com",
        "33across.com",
        "triplelift.com",
        "sovrn.com",
        "lijit.com",
        "advertising.com",
        "amazon-adsystem.com",
        "googlesyndication.com",
        "googleadservices.com",
        "doubleclick.net",
        "googletagservices.com",
        "googletagmanager.com",
        "google-analytics.com",
        "adservice.google.com",
        "pagead2.googlesyndication.com",
        "tpc.googlesyndication.com",
        "imasdk.googleapis.com",
        "scorecardresearch.com",
        "quantserve.com",
        "histats.com",
        "statcounter.com",
        "yandex.ru",
        "mc.yandex.ru",
        "an.yandex.ru",
        "hotjar.com",
        "clarity.ms",
        "fullstory.com",
        "facebook.net",
        "connect.facebook.net",
        "analytics.tiktok.com",
        // Anti-devtools / redirect trap CDNs commonly injected in anime embeds
        "disable-devtool.min.js",
        "whos.amung.us",
        "amung.us",
        "dtscdn.com",
        "dolohen.com",
        "al5sm.com",
        "groleegni.net",
        "pippio.com",
        "adsco.re",
        "adtng.com",
        "adxadserv.com",
        "adxpremium.services",
        "blueduckredapple.com",
        "cdna.ads",
        "chaturbate.com",
        "stripchat.com",
        "bongacams.com",
        "livejasmin.com",
        "bet365.com",
        "1xbet.com",
        "melbet.com"
    ));

    private static final Pattern BLOCKED_URL_PATTERN = Pattern.compile(
        "(?i)(/ads/|/adserv|/adclick|/popunder|/popup\\.js|/pop\\.js|/prebid|/vast\\.xml|/vpaid|doubleclick|googlesyndication|adsterra|popads|popcash|propeller|monetag|exoclick|disable-devtool|devtools-detector|onclick|pagead|bannerad|interstitial)"
    );

    private static final Set<String> ALLOWED_TRUSTED_HOSTS = new HashSet<>(Arrays.asList(
        "s4.anilist.co",
        "graphql.anilist.co",
        "api.allanime.day",
        "zenkai.devs.surf",
        "zenkai-roan.vercel.app",
        "fonts.gstatic.com",
        "fonts.googleapis.com",
        "cdn.myanimelist.net",
        "api.jikan.moe",
        "api.aniskip.com",
        "media.kitsu.app",
        "media.kitsu.io"
    ));

    private static final Set<String> SAFE_EXTERNAL_HOSTS = new HashSet<>(Arrays.asList(
        "zenkai.devs.surf",
        "zenkai-roan.vercel.app",
        "anilist.co",
        "myanimelist.net",
        "youtube.com",
        "www.youtube.com",
        "youtu.be",
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "raw.githubusercontent.com"
    ));

    private static volatile String cachedServerUrl;
    private static volatile String cachedServerHost;

    private AdBlocker() {}

    /**
     * Extracts and lower-cases the host portion of a URL string without invoking
     * {@link Uri#parse(String)} on every intercepted WebView request.
     */
    public static String extractNormalizedHost(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty()) return null;
        if (rawUrl.equals(cachedServerUrl)) {
            return cachedServerHost;
        }
        String parsedHost = parseHostWithoutAndroidUri(rawUrl);
        cachedServerUrl = rawUrl;
        cachedServerHost = parsedHost;
        return parsedHost;
    }

    private static String parseHostWithoutAndroidUri(String rawUrl) {
        int schemeIdx = rawUrl.indexOf("://");
        int start = schemeIdx >= 0 ? schemeIdx + 3 : 0;
        int len = rawUrl.length();
        if (start >= len) return null;

        int end = len;
        for (int i = start; i < len; i++) {
            char c = rawUrl.charAt(i);
            if (c == '/' || c == '?' || c == '#') {
                end = i;
                break;
            }
        }
        String authority = rawUrl.substring(start, end);
        int atIdx = authority.lastIndexOf('@');
        if (atIdx >= 0) {
            authority = authority.substring(atIdx + 1);
        }
        if (authority.isEmpty()) return null;

        // Handle bracketed IPv6 literal or host:port
        if (authority.charAt(0) == '[') {
            int closeBracket = authority.indexOf(']');
            if (closeBracket > 1) {
                return authority.substring(1, closeBracket).toLowerCase(Locale.ROOT);
            }
            return null;
        }
        int colonIdx = authority.indexOf(':');
        String host = colonIdx >= 0 ? authority.substring(0, colonIdx) : authority;
        return host.isEmpty() ? null : host.toLowerCase(Locale.ROOT);
    }

    public static boolean isAppOrigin(Uri uri, String serverUrl) {
        return isAppOriginForHost(uri, extractNormalizedHost(serverUrl));
    }

    public static boolean isAppOriginForHost(Uri uri, String normalizedAppHost) {
        if (uri == null) return false;
        return isAppOriginHost(uri.getHost(), normalizedAppHost);
    }

    static boolean isAppOriginHost(String host, String normalizedAppHost) {
        if (host == null || host.isEmpty()) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        if ("localhost".equals(lower) || "127.0.0.1".equals(lower)) return true;
        return normalizedAppHost != null && !normalizedAppHost.isEmpty() && lower.equals(normalizedAppHost);
    }

    static boolean isTrustedHost(String lowerHost) {
        if (lowerHost == null || lowerHost.isEmpty()) return false;
        if (ALLOWED_TRUSTED_HOSTS.contains(lowerHost)) return true;
        return lowerHost.endsWith(".zenkai.devs.surf")
            || lowerHost.endsWith(".zenkai-roan.vercel.app");
    }

    public static boolean isSafeExternalLink(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        if (!"https".equalsIgnoreCase(scheme)) return false;
        String host = uri.getHost();
        if (host == null) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        if (SAFE_EXTERNAL_HOSTS.contains(lower)) return true;
        for (String safe : SAFE_EXTERNAL_HOSTS) {
            if (lower.endsWith("." + safe)) return true;
        }
        return false;
    }

    public static boolean shouldBlock(Uri uri, String serverUrl) {
        return shouldBlockForHost(uri, extractNormalizedHost(serverUrl));
    }

    public static boolean shouldBlockForHost(Uri uri, String normalizedAppHost) {
        if (uri == null) return false;
        String host = uri.getHost();
        if (isAppOriginHost(host, normalizedAppHost)) return false;

        String scheme = uri.getScheme();
        if (scheme == null) return false;
        String lowerScheme = scheme.toLowerCase(Locale.ROOT);
        if ("intent".equals(lowerScheme) || "market".equals(lowerScheme) || "tel".equals(lowerScheme)) {
            return true;
        }
        if (!"http".equals(lowerScheme) && !"https".equals(lowerScheme)) {
            return false;
        }

        if (host != null) {
            String lowerHost = host.toLowerCase(Locale.ROOT);
            // O(1) trusted-host fast-path checked before uri.toString() or regex matching.
            if (isTrustedHost(lowerHost)) {
                return false;
            }
            if (isBlockedDomain(lowerHost)) {
                return true;
            }
        }

        // Fast-path for streaming media segments/manifests/subtitles on non-blocked hosts
        // so third-party HLS segments skip the 22-branch regex on the WebView IO thread.
        if (hasSafeMediaExtension(uri.getPath())) {
            return false;
        }

        String full = uri.toString();
        return BLOCKED_URL_PATTERN.matcher(full).find();
    }

    /**
     * Pure-Java entry point mirroring {@link #shouldBlockForHost(Uri, String)}
     * for host-JVM unit tests without requiring Android's {@link Uri} runtime.
     */
    static boolean shouldBlockParts(
        String scheme,
        String host,
        String fullUrl,
        String normalizedAppHost
    ) {
        if (isAppOriginHost(host, normalizedAppHost)) return false;
        if (scheme == null) return false;
        String lowerScheme = scheme.toLowerCase(Locale.ROOT);
        if ("intent".equals(lowerScheme) || "market".equals(lowerScheme) || "tel".equals(lowerScheme)) {
            return true;
        }
        if (!"http".equals(lowerScheme) && !"https".equals(lowerScheme)) {
            return false;
        }
        if (host != null) {
            String lowerHost = host.toLowerCase(Locale.ROOT);
            if (isTrustedHost(lowerHost)) {
                return false;
            }
            if (isBlockedDomain(lowerHost)) {
                return true;
            }
        }
        if (hasSafeMediaExtension(extractPathFromUrl(fullUrl))) {
            return false;
        }
        return fullUrl != null && BLOCKED_URL_PATTERN.matcher(fullUrl).find();
    }

    static boolean hasSafeMediaExtension(String path) {
        if (path == null || path.length() < 3) return false;
        int end = path.length();
        // Trim any trailing query/fragment if a raw URL fragment slipped in
        for (int i = 0; i < end; i++) {
            char c = path.charAt(i);
            if (c == '?' || c == '#') {
                end = i;
                break;
            }
        }
        if (end < 3) return false;
        String lower = path.substring(Math.max(0, end - 5), end).toLowerCase(Locale.ROOT);
        return lower.endsWith(".ts")
            || lower.endsWith(".m4s")
            || lower.endsWith(".mp4")
            || lower.endsWith(".m3u8")
            || lower.endsWith(".aac")
            || lower.endsWith(".vtt");
    }

    private static String extractPathFromUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty()) return null;
        int schemeIdx = rawUrl.indexOf("://");
        int start = schemeIdx >= 0 ? schemeIdx + 3 : 0;
        int pathStart = rawUrl.indexOf('/', start);
        if (pathStart < 0) return null;
        int end = rawUrl.length();
        for (int i = pathStart; i < end; i++) {
            char c = rawUrl.charAt(i);
            if (c == '?' || c == '#') {
                end = i;
                break;
            }
        }
        return rawUrl.substring(pathStart, end);
    }

    private static boolean isBlockedDomain(String host) {
        if (BLOCKED_DOMAINS.contains(host)) return true;
        int dot = host.indexOf('.');
        while (dot > 0 && dot < host.length() - 1) {
            String parent = host.substring(dot + 1);
            if (BLOCKED_DOMAINS.contains(parent)) return true;
            dot = host.indexOf('.', dot + 1);
        }
        return false;
    }

    public static WebResourceResponse emptyBlockedResponse() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
            "text/plain",
            "utf-8",
            204,
            "Blocked",
            headers,
            new ByteArrayInputStream(new byte[0])
        );
    }
}
