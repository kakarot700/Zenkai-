package app.otaku.anime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class AndroidPipPolicyUnitTest {

    @Test
    public void isWatchRouteUrl_onlyMatchesWatchAndPlayRoutes() {
        assertTrue(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/watch/abc123/1"));
        assertTrue(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/watch/abc123/12?lang=sub"));
        assertTrue(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/play/clip-42"));
        assertTrue(AndroidPipPolicy.isWatchRouteUrl("https://localhost/watch/abc123/1"));
        assertTrue(AndroidPipPolicy.isWatchRouteUrl("/watch/abc123/1"));
        assertTrue(AndroidPipPolicy.isWatchRouteUrl("/play/clip-42"));

        assertFalse(AndroidPipPolicy.isWatchRouteUrl(null));
        assertFalse(AndroidPipPolicy.isWatchRouteUrl(""));
        assertFalse(AndroidPipPolicy.isWatchRouteUrl("https://localhost/"));
        assertFalse(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/"));
        assertFalse(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/browse"));
        assertFalse(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/browse?sort=trending"));
        assertFalse(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/anime/abc123"));
        assertFalse(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/schedule"));
        assertFalse(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/settings"));
        assertFalse(AndroidPipPolicy.isWatchRouteUrl("https://localhost/#/watchlist"));
    }

    @Test
    public void extractRoutePath_handlesHashAndPlainUrls() {
        assertEquals("/watch/show/3", AndroidPipPolicy.extractRoutePath("https://localhost/#/watch/show/3?t=45"));
        assertEquals("/anime/show", AndroidPipPolicy.extractRoutePath("https://localhost/#/anime/show"));
        assertEquals("/", AndroidPipPolicy.extractRoutePath("https://localhost/#"));
        assertEquals("/", AndroidPipPolicy.extractRoutePath("https://localhost"));
        assertEquals("/browse", AndroidPipPolicy.extractRoutePath("https://localhost/browse?page=2"));
    }

    @Test
    public void shouldEnableAutoPip_strictlyRequiresActiveWatchPlayback() {
        assertTrue(AndroidPipPolicy.shouldEnableAutoPip(true, false, false, true));

        // Non-Watch route (Browse, Anime Detail, Home) MUST NEVER enable auto-PiP
        assertFalse(AndroidPipPolicy.shouldEnableAutoPip(true, false, false, false));

        // Paused / ended / unmounted player MUST NEVER enable auto-PiP
        assertFalse(AndroidPipPolicy.shouldEnableAutoPip(false, false, false, true));

        // Audio-only mode uses foreground service, not video PiP
        assertFalse(AndroidPipPolicy.shouldEnableAutoPip(true, true, false, true));

        // Suppressed (e.g., launching external native player activity) MUST NOT enable auto-PiP
        assertFalse(AndroidPipPolicy.shouldEnableAutoPip(true, false, true, true));
    }

    @Test
    public void shouldEnterPipOnUserLeave_enforcesSdkAndPlaybackGuards() {
        // API 26-30 with active watch playback enters PiP
        assertTrue(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(26, false, true, true, false, false, true)
        );
        assertTrue(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(30, false, true, true, false, false, true)
        );

        // API 31+ delegates to setAutoEnterEnabled, never onUserLeaveHint
        assertFalse(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(31, false, true, true, false, false, true)
        );
        assertFalse(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(35, false, true, true, false, false, true)
        );

        // Pre-API 26 never enters PiP
        assertFalse(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(25, false, true, true, false, false, true)
        );

        // Already in PiP or missing feature
        assertFalse(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(30, true, true, true, false, false, true)
        );
        assertFalse(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(30, false, false, true, false, false, true)
        );

        // Non-Watch route, paused, audio-only, or suppressed
        assertFalse(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(30, false, true, true, false, false, false)
        );
        assertFalse(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(30, false, true, false, false, false, true)
        );
        assertFalse(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(30, false, true, true, true, false, true)
        );
        assertFalse(
            AndroidPipPolicy.shouldEnterPipOnUserLeave(30, false, true, true, false, true, true)
        );
    }

    @Test
    public void shouldUseSeamlessResize_isDisabledForWebViewCleanTransitions() {
        assertFalse(AndroidPipPolicy.shouldUseSeamlessResize());
    }
}
