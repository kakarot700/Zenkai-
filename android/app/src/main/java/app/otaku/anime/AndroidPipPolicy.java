package app.otaku.anime;

import java.util.Locale;

/**
 * Pure, framework-independent Picture-in-Picture eligibility and policy helpers
 * for MainActivity. Kept free of Android SDK dependencies so it can be verified
 * directly by JVM JUnit tests.
 */
final class AndroidPipPolicy {

    static final int SDK_INT_O = 26;
    static final int SDK_INT_S = 31;

    private AndroidPipPolicy() {}

    /**
     * Returns true ONLY when the given URL points to an active Watch or Play route
     * (either via HashRouter fragment `#/watch/...` / `#/play/...` or path `/watch/...` / `/play/...`).
     * Returns false for Home (`/`), Browse (`/browse`), Anime Detail (`/anime/...`),
     * Settings, Schedule, or any null/blank/non-watch URL.
     */
    static boolean isWatchRouteUrl(String url) {
        if (url == null || url.isEmpty()) {
            return false;
        }
        String candidate = extractRoutePath(url);
        if (candidate == null || candidate.isEmpty()) {
            return false;
        }
        String normalized = candidate.toLowerCase(Locale.US);
        return (
            normalized.equals("/watch") ||
            normalized.startsWith("/watch/") ||
            normalized.equals("/play") ||
            normalized.startsWith("/play/")
        );
    }

    /**
     * Extracts the SPA route pathname from a full URL (prioritizing HashRouter fragments
     * like `https://localhost/#/watch/123/1?foo=bar`) or a bare pathname.
     */
    static String extractRoutePath(String url) {
        if (url == null) return "";
        String trimmed = url.trim();
        if (trimmed.isEmpty()) return "";

        int hashIdx = trimmed.indexOf('#');
        if (hashIdx >= 0) {
            String fragment = trimmed.substring(hashIdx + 1);
            int qIdx = fragment.indexOf('?');
            if (qIdx >= 0) {
                fragment = fragment.substring(0, qIdx);
            }
            if (!fragment.isEmpty()) {
                return fragment.startsWith("/") ? fragment : ("/" + fragment);
            }
            // Empty hash (`https://localhost/#`) resolves to root `/`
            return "/";
        }

        // Strip scheme + authority if present (e.g. `https://localhost/watch/123/1`)
        int schemeIdx = trimmed.indexOf("://");
        String pathPart;
        if (schemeIdx >= 0) {
            int pathStart = trimmed.indexOf('/', schemeIdx + 3);
            if (pathStart < 0) {
                return "/";
            }
            pathPart = trimmed.substring(pathStart);
        } else {
            pathPart = trimmed;
        }

        int qIdx = pathPart.indexOf('?');
        if (qIdx >= 0) {
            pathPart = pathPart.substring(0, qIdx);
        }
        if (pathPart.isEmpty()) {
            return "/";
        }
        return pathPart.startsWith("/") ? pathPart : ("/" + pathPart);
    }

    /**
     * Strictly gates Android 12+ auto-PiP (`setAutoEnterEnabled`) so PiP can ONLY
     * trigger when a real Watch/Play video is actively playing (not paused, not ended,
     * not audio-only, not suppressed for native player handoff, and not on Browse/Detail/Home).
     */
    static boolean shouldEnableAutoPip(
        boolean pipPlaying,
        boolean audioOnlyActive,
        boolean suppressNextUserLeavePip,
        boolean onWatchRoute
    ) {
        return pipPlaying && !audioOnlyActive && !suppressNextUserLeavePip && onWatchRoute;
    }

    /**
     * Strictly gates Android 8-11 (API 26-30) `onUserLeaveHint()` PiP entry.
     * On API 31+, `setAutoEnterEnabled(...)` handles seamless entry instead.
     */
    static boolean shouldEnterPipOnUserLeave(
        int sdkInt,
        boolean isInPipMode,
        boolean hasPipFeature,
        boolean pipPlaying,
        boolean audioOnlyActive,
        boolean suppressNextUserLeavePip,
        boolean onWatchRoute
    ) {
        if (sdkInt < SDK_INT_O || sdkInt >= SDK_INT_S) {
            return false;
        }
        if (isInPipMode || !hasPipFeature) {
            return false;
        }
        return shouldEnableAutoPip(
            pipPlaying,
            audioOnlyActive,
            suppressNextUserLeavePip,
            onWatchRoute
        );
    }

    /**
     * WebView-backed activities should disable seamless resize so Android 12+ uses a clean
     * cross-fade instead of stretching/clipping a stale WebView surface in the top-left corner
     * while Chromium asynchronously re-layouts to the new PiP or fullscreen viewport.
     */
    static boolean shouldUseSeamlessResize() {
        return false;
    }
}
