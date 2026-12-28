package app.otaku.anime.download;

import java.net.URI;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure Java HLS master & media playlist parser supporting variant height
 * selection, AES-128 key directives, EXT-X-MAP init segments, clip windowing,
 * and elapsed-time segment alignment for mid-download provider failover.
 */
public final class HlsPlaylistParser {

    public static final class Variant {
        public final String url;
        public final int bandwidth;
        public final int height;

        public Variant(String url, int bandwidth, int height) {
            this.url = url;
            this.bandwidth = bandwidth;
            this.height = height;
        }
    }

    public static final class Segment {
        public final int index;
        public final String url;
        public final double durationSec;
        public final double startSec;
        public final String keyUri;
        public final String keyIvHex;
        public final String mapUri;

        public Segment(
            int index,
            String url,
            double durationSec,
            double startSec,
            String keyUri,
            String keyIvHex,
            String mapUri
        ) {
            this.index = index;
            this.url = url;
            this.durationSec = durationSec;
            this.startSec = startSec;
            this.keyUri = keyUri;
            this.keyIvHex = keyIvHex;
            this.mapUri = mapUri;
        }
    }

    public static final class MediaPlaylist {
        public final List<Segment> segments;
        public final double totalDurationSec;
        public final boolean hasInitMap;
        public final long mediaSequence;

        public MediaPlaylist(
            List<Segment> segments,
            double totalDurationSec,
            boolean hasInitMap,
            long mediaSequence
        ) {
            this.segments = segments;
            this.totalDurationSec = totalDurationSec;
            this.hasInitMap = hasInitMap;
            this.mediaSequence = mediaSequence;
        }
    }

    private static final Pattern BANDWIDTH_PATTERN = Pattern.compile("BANDWIDTH=(\\d+)");
    private static final Pattern RESOLUTION_PATTERN = Pattern.compile("RESOLUTION=\\d+x(\\d+)");
    private static final Pattern URI_ATTR_PATTERN = Pattern.compile("URI=\"([^\"]+)\"");
    private static final Pattern IV_ATTR_PATTERN = Pattern.compile("IV=0x([0-9a-fA-F]+)");
    private static final Pattern METHOD_ATTR_PATTERN = Pattern.compile("METHOD=([A-Z0-9-]+)");

    private HlsPlaylistParser() {}

    public static boolean isMasterPlaylist(String text) {
        return text != null && text.contains("#EXT-X-STREAM-INF");
    }

    public static boolean isHlsPlaylist(String text) {
        return text != null && text.trim().startsWith("#EXTM3U");
    }

    public static List<Variant> parseMasterVariants(String baseUrl, String text) {
        List<Variant> variants = new ArrayList<>();
        if (text == null || text.isEmpty()) return variants;

        String[] lines = text.split("\\r?\\n");
        int pendingBandwidth = 0;
        int pendingHeight = 0;
        boolean awaitingUri = false;

        for (String raw : lines) {
            String line = raw.trim();
            if (line.isEmpty()) continue;
            if (line.startsWith("#EXT-X-STREAM-INF:")) {
                pendingBandwidth = 0;
                pendingHeight = 0;
                Matcher bm = BANDWIDTH_PATTERN.matcher(line);
                if (bm.find()) {
                    try {
                        pendingBandwidth = Integer.parseInt(bm.group(1));
                    } catch (NumberFormatException ignored) {
                        /* ignore */
                    }
                }
                Matcher rm = RESOLUTION_PATTERN.matcher(line);
                if (rm.find()) {
                    try {
                        pendingHeight = Integer.parseInt(rm.group(1));
                    } catch (NumberFormatException ignored) {
                        /* ignore */
                    }
                }
                awaitingUri = true;
            } else if (awaitingUri && !line.startsWith("#")) {
                String resolved = resolveUrl(baseUrl, line);
                if (resolved != null && DownloadUrlValidator.isSafePublicHttpsUrl(resolved)) {
                    variants.add(new Variant(resolved, pendingBandwidth, pendingHeight));
                }
                awaitingUri = false;
            }
        }
        return variants;
    }

    public static Variant pickVariant(List<Variant> variants, int targetHeight, int maxHeight) {
        if (variants == null || variants.isEmpty()) return null;

        if (targetHeight > 0) {
            for (Variant v : variants) {
                if (v.height == targetHeight) return v;
            }
            Variant closest = null;
            int minDiff = Integer.MAX_VALUE;
            for (Variant v : variants) {
                if (v.height > 0) {
                    int diff = Math.abs(v.height - targetHeight);
                    if (diff < minDiff) {
                        minDiff = diff;
                        closest = v;
                    }
                }
            }
            if (closest != null) return closest;
        }

        Variant bestCapped = null;
        for (Variant v : variants) {
            if (maxHeight > 0 && v.height > maxHeight) continue;
            if (bestCapped == null || v.height > bestCapped.height ||
                (v.height == bestCapped.height && v.bandwidth > bestCapped.bandwidth)) {
                bestCapped = v;
            }
        }
        if (bestCapped != null) return bestCapped;

        Variant bestOverall = variants.get(0);
        for (Variant v : variants) {
            if (v.bandwidth > bestOverall.bandwidth) {
                bestOverall = v;
            }
        }
        return bestOverall;
    }

    public static MediaPlaylist parseMediaPlaylist(
        String baseUrl,
        String text,
        double clipStartSec,
        double clipEndSec
    ) {
        List<Segment> allSegments = new ArrayList<>();
        if (text == null || text.isEmpty()) {
            return new MediaPlaylist(allSegments, 0.0, false, 0L);
        }

        String[] lines = text.split("\\r?\\n");
        double pendingDuration = 0.0;
        double cursorSec = 0.0;
        String activeKeyUri = null;
        String activeKeyIv = null;
        String activeMapUri = null;
        boolean hasInitMap = false;
        long mediaSequence = 0L;

        for (String raw : lines) {
            String line = raw.trim();
            if (line.isEmpty()) continue;

            if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
                try {
                    mediaSequence = Long.parseLong(line.substring("#EXT-X-MEDIA-SEQUENCE:".length()).trim());
                } catch (NumberFormatException ignored) {
                    /* ignore */
                }
            } else if (line.startsWith("#EXT-X-KEY:")) {
                Matcher mm = METHOD_ATTR_PATTERN.matcher(line);
                String method = mm.find() ? mm.group(1).toUpperCase(Locale.ROOT) : "NONE";
                if ("NONE".equals(method)) {
                    activeKeyUri = null;
                    activeKeyIv = null;
                } else if ("AES-128".equals(method)) {
                    Matcher um = URI_ATTR_PATTERN.matcher(line);
                    activeKeyUri = um.find() ? resolveUrl(baseUrl, um.group(1)) : null;
                    Matcher im = IV_ATTR_PATTERN.matcher(line);
                    activeKeyIv = im.find() ? im.group(1) : null;
                }
            } else if (line.startsWith("#EXT-X-MAP:")) {
                Matcher um = URI_ATTR_PATTERN.matcher(line);
                if (um.find()) {
                    String resolvedMap = resolveUrl(baseUrl, um.group(1));
                    if (resolvedMap != null && DownloadUrlValidator.isSafePublicHttpsUrl(resolvedMap)) {
                        activeMapUri = resolvedMap;
                        hasInitMap = true;
                    }
                }
            } else if (line.startsWith("#EXTINF:")) {
                String rest = line.substring("#EXTINF:".length());
                int comma = rest.indexOf(',');
                String durPart = comma >= 0 ? rest.substring(0, comma).trim() : rest.trim();
                try {
                    pendingDuration = Double.parseDouble(durPart);
                } catch (NumberFormatException ignored) {
                    pendingDuration = 0.0;
                }
            } else if (!line.startsWith("#")) {
                String resolvedSeg = resolveUrl(baseUrl, line);
                if (resolvedSeg != null && DownloadUrlValidator.isSafePublicHttpsUrl(resolvedSeg)) {
                    allSegments.add(
                        new Segment(
                            allSegments.size(),
                            resolvedSeg,
                            pendingDuration,
                            cursorSec,
                            activeKeyUri,
                            activeKeyIv,
                            activeMapUri
                        )
                    );
                }
                cursorSec += Math.max(0.0, pendingDuration);
                pendingDuration = 0.0;
            }
        }

        if (clipStartSec >= 0 && clipEndSec > clipStartSec) {
            List<Segment> clipped = new ArrayList<>();
            double clippedDuration = 0.0;
            for (Segment seg : allSegments) {
                double segEnd = seg.startSec + seg.durationSec;
                if (segEnd > clipStartSec && seg.startSec < clipEndSec) {
                    clipped.add(
                        new Segment(
                            clipped.size(),
                            seg.url,
                            seg.durationSec,
                            clippedDuration,
                            seg.keyUri,
                            seg.keyIvHex,
                            seg.mapUri
                        )
                    );
                    clippedDuration += Math.max(0.0, seg.durationSec);
                }
            }
            return new MediaPlaylist(clipped, clippedDuration, hasInitMap, mediaSequence);
        }

        return new MediaPlaylist(allSegments, cursorSec, hasInitMap, mediaSequence);
    }

    /**
     * Find the segment index in a failover playlist closest to `elapsedSeconds`
     * so mid-download provider switches resume without re-downloading completed video.
     */
    public static int findAlignedSegmentIndex(List<Segment> segments, double elapsedSeconds) {
        if (segments == null || segments.isEmpty() || elapsedSeconds <= 0.0) return 0;
        for (int i = 0; i < segments.size(); i++) {
            Segment seg = segments.get(i);
            if (seg.startSec + seg.durationSec >= elapsedSeconds - 0.25) {
                return i;
            }
        }
        return segments.size() - 1;
    }

    public static String resolveUrl(String baseUrl, String relative) {
        if (relative == null || relative.trim().isEmpty()) return null;
        String trimmed = relative.trim();
        try {
            if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
                return trimmed;
            }
            URI base = URI.create(baseUrl);
            return base.resolve(trimmed).toString();
        } catch (Exception e) {
            return null;
        }
    }
}
