package app.otaku.anime;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class AdBlockerUnitTest {

    @Test
    public void extractNormalizedHost_parsesAndNormalizesServerUrls() {
        assertEquals("localhost", AdBlocker.extractNormalizedHost("https://localhost"));
        assertEquals("localhost", AdBlocker.extractNormalizedHost("https://LOCALHOST:8100/app"));
        assertEquals("zenkai.devs.surf", AdBlocker.extractNormalizedHost("https://Zenkai.Devs.Surf/watch/1"));
        assertEquals("127.0.0.1", AdBlocker.extractNormalizedHost("http://127.0.0.1:5173/?q=1"));
        assertNull(AdBlocker.extractNormalizedHost(null));
        assertNull(AdBlocker.extractNormalizedHost(""));
    }

    @Test
    public void isAppOriginHost_recognizesLocalAndConfiguredAppOrigin() {
        String appHost = AdBlocker.extractNormalizedHost("https://app.zenkai.internal:8443");
        assertTrue(AdBlocker.isAppOriginHost("localhost", appHost));
        assertTrue(AdBlocker.isAppOriginHost("127.0.0.1", appHost));
        assertTrue(AdBlocker.isAppOriginHost("APP.ZENKAI.INTERNAL", appHost));
        assertFalse(AdBlocker.isAppOriginHost("popads.net", appHost));
        assertFalse(AdBlocker.isAppOriginHost(null, appHost));
    }

    @Test
    public void trustedHostsFastPath_allowsTrustedHostsBeforeRegexMatching() {
        String appHost = AdBlocker.extractNormalizedHost("https://localhost");

        // Even if path/query contains tokens that match BLOCKED_URL_PATTERN (e.g. /ads/, popup.js),
        // trusted hosts must short-circuit before regex evaluation.
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "s4.anilist.co",
            "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx1-popup.js.jpg",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "graphql.anilist.co",
            "https://graphql.anilist.co/",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "api.allanime.day",
            "https://api.allanime.day/api?query=/ads/",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "zenkai.devs.surf",
            "https://zenkai.devs.surf/api/media?u=https%3A%2F%2Fpopads.net%2Fseg.ts",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "preview.zenkai.devs.surf",
            "https://preview.zenkai.devs.surf/api/source?mode=race&popunder=0",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "zenkai.devs.surf",
            "https://zenkai.devs.surf/api/media?u=https%3A%2F%2Fcdn.example.com%2Fads%2Fseg.ts",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "zenkai-roan.vercel.app",
            "https://zenkai-roan.vercel.app/api/media?u=https%3A%2F%2Fpopads.net%2Fseg.ts",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "preview.zenkai-roan.vercel.app",
            "https://preview.zenkai-roan.vercel.app/api/source?mode=race&popunder=0",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "fonts.gstatic.com",
            "https://fonts.gstatic.com/s/inter/v18/font.woff2",
            appHost
        ));
    }

    @Test
    public void shouldBlockParts_blocksAdDomainsSubdomainsSchemesAndUrlPatterns() {
        String appHost = AdBlocker.extractNormalizedHost("https://localhost");

        // Known ad domains & subdomains
        assertTrue(AdBlocker.shouldBlockParts("https", "popads.net", "https://popads.net/c.js", appHost));
        assertTrue(AdBlocker.shouldBlockParts("https", "cdn.sub.doubleclick.net", "https://cdn.sub.doubleclick.net/gampad", appHost));
        assertTrue(AdBlocker.shouldBlockParts("https", "x.effectivegatecpm.com", "https://x.effectivegatecpm.com/invoke.js", appHost));

        // Dangerous redirect schemes
        assertTrue(AdBlocker.shouldBlockParts("intent", "play.google.com", "intent://details#Intent;end", appHost));
        assertTrue(AdBlocker.shouldBlockParts("market", "details", "market://details?id=com.spam", appHost));
        assertTrue(AdBlocker.shouldBlockParts("tel", null, "tel:+15551234567", appHost));

        // Regex URL pattern match on non-trusted host
        assertTrue(AdBlocker.shouldBlockParts(
            "https",
            "embed.unknown-player.example",
            "https://embed.unknown-player.example/static/popunder.min.js",
            appHost
        ));
        assertTrue(AdBlocker.shouldBlockParts(
            "https",
            "embed.unknown-player.example",
            "https://embed.unknown-player.example/ads/vast.xml",
            appHost
        ));
    }

    @Test
    public void shouldBlockParts_allowsNormalVideoCdnsAndNonHttpSchemes() {
        String appHost = AdBlocker.extractNormalizedHost("https://localhost");

        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "cdn.megaplay.buzz",
            "https://cdn.megaplay.buzz/hls/ep1/seg_0001.ts",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "blob",
            null,
            "blob:https://localhost/1234-5678",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "data",
            null,
            "data:image/png;base64,iVBORw0KGgo=",
            appHost
        ));
    }

    @Test
    public void mediaExtensionFastPath_skipsRegexOnThirdPartyCdnsButStillBlocksAdDomains() {
        String appHost = AdBlocker.extractNormalizedHost("https://localhost");

        // Third-party video CDN paths containing regex tokens (e.g. /ads/ or popunder)
        // with media extensions must short-circuit via the O(1) media fast-path.
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "edge-01.anime-cdn.example",
            "https://edge-01.anime-cdn.example/ads/seg_0001.ts?token=abc",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "edge-01.anime-cdn.example",
            "https://edge-01.anime-cdn.example/popunder/init.m4s",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "edge-01.anime-cdn.example",
            "https://edge-01.anime-cdn.example/ads/master.m3u8?exp=123",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "edge-01.anime-cdn.example",
            "https://edge-01.anime-cdn.example/ads/video.mp4",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "edge-01.anime-cdn.example",
            "https://edge-01.anime-cdn.example/ads/audio.aac",
            appHost
        ));
        assertFalse(AdBlocker.shouldBlockParts(
            "https",
            "edge-01.anime-cdn.example",
            "https://edge-01.anime-cdn.example/ads/subs.vtt",
            appHost
        ));

        // Known blocked ad domains MUST STILL be blocked even if serving media extensions.
        assertTrue(AdBlocker.shouldBlockParts(
            "https",
            "popads.net",
            "https://popads.net/video/promo.mp4",
            appHost
        ));
        assertTrue(AdBlocker.shouldBlockParts(
            "https",
            "cdn.doubleclick.net",
            "https://cdn.doubleclick.net/hls/ad.ts",
            appHost
        ));
    }
}
