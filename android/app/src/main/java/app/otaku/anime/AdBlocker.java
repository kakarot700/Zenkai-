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

    private static final Set<String> SAFE_EXTERNAL_HOSTS = new HashSet<>(Arrays.asList(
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

    private AdBlocker() {}

    public static boolean isAppOrigin(Uri uri, String serverUrl) {
        if (uri == null) return false;
        String host = uri.getHost();
        if (host == null) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        if ("localhost".equals(lower) || "127.0.0.1".equals(lower)) return true;
        if (serverUrl != null && !serverUrl.isEmpty()) {
            Uri serverUri = Uri.parse(serverUrl);
            if (serverUri.getHost() != null && lower.equals(serverUri.getHost().toLowerCase(Locale.ROOT))) {
                return true;
            }
        }
        return false;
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
        if (uri == null) return false;
        if (isAppOrigin(uri, serverUrl)) return false;

        String scheme = uri.getScheme();
        if (scheme == null) return false;
        String lowerScheme = scheme.toLowerCase(Locale.ROOT);
        if ("intent".equals(lowerScheme) || "market".equals(lowerScheme) || "tel".equals(lowerScheme)) {
            return true;
        }
        if (!"http".equals(lowerScheme) && !"https".equals(lowerScheme)) {
            return false;
        }

        String host = uri.getHost();
        if (host != null) {
            String lowerHost = host.toLowerCase(Locale.ROOT);
            // Never intercept Zenkai's own API & media relay host (query strings
            // contain encoded upstream CDN URLs that must not trip regex filters).
            if ("zenkai-roan.vercel.app".equals(lowerHost)
                || lowerHost.endsWith(".zenkai-roan.vercel.app")) {
                return false;
            }
            if (isBlockedDomain(lowerHost)) {
                return true;
            }
        }

        String full = uri.toString();
        return BLOCKED_URL_PATTERN.matcher(full).find();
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
