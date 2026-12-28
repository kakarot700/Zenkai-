package app.otaku.anime;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import okhttp3.Dns;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Localhost-only (127.0.0.1) OkHttp media relay for Capacitor Android WebView.
 *
 * Bypasses cloud serverless relay hops by fetching upstream HLS manifests and
 * segments directly from the device's own IP with HTTP/2 connection pooling,
 * Range (206) support, CORS headers, per-session cryptographic token auth, and
 * full IPv4/IPv6/CGNAT SSRF protection.
 */
public final class LocalMediaProxyServer {

    private static final int MAX_REDIRECTS = 5;
    private static final int MAX_HEADER_LINE_BYTES = 8192;
    private static final int MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
    private static final int STREAM_BUFFER_BYTES = 64 * 1024;
    private static final int MAX_KEEP_ALIVE_REQUESTS = 64;
    private static final int KEEP_ALIVE_IDLE_TIMEOUT_MS = 3_000;
    private static final int WORKER_CORE_THREADS = 4;
    private static final int WORKER_MAX_THREADS = 24;
    private static final int WORKER_QUEUE_CAPACITY = 64;
    private static final long VERIFIED_HOST_DNS_TTL_MS = 60_000L;
    private static final int MAX_VERIFIED_HOST_CACHE = 128;
    private static final String USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

    private static final Pattern URI_ATTR_PATTERN = Pattern.compile("URI=\"([^\"]+)\"");
    private static final Pattern STREAM_INF_PATTERN = Pattern.compile("^#EXT-X-STREAM-INF(?::|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern PLAYLIST_TAG_PATTERN = Pattern.compile("^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF)(?::|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern ASSET_ONLY_TAG_PATTERN = Pattern.compile("^#EXT-X-(?:KEY|MAP)(?::|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern M3U8_PATH_PATTERN = Pattern.compile("\\.m3u8?$", Pattern.CASE_INSENSITIVE);

    private final String authToken;
    private final OkHttpClient httpClient;
    private final boolean allowLoopbackUpstreamForTest;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final ConcurrentHashMap<String, Long> verifiedPublicHosts = new ConcurrentHashMap<>();

    private volatile ServerSocket serverSocket;
    private volatile int boundPort = -1;
    private Thread acceptThread;
    private ExecutorService workerPool;

    public LocalMediaProxyServer() {
        this(false);
    }

    LocalMediaProxyServer(boolean allowLoopbackUpstreamForTest) {
        this.authToken = generateSessionToken();
        this.allowLoopbackUpstreamForTest = allowLoopbackUpstreamForTest;
        Dns ssrfSafeDns = hostname -> {
            List<InetAddress> addresses = Dns.SYSTEM.lookup(hostname);
            if (allowLoopbackUpstreamForTest && ("127.0.0.1".equals(hostname) || "localhost".equalsIgnoreCase(hostname))) {
                return addresses;
            }
            List<InetAddress> safe = new ArrayList<>(addresses.size());
            for (InetAddress addr : addresses) {
                if (isPrivateInetAddress(addr)) {
                    throw new UnknownHostException("Resolved IP blocked by SSRF guard: " + hostname);
                }
                safe.add(addr);
            }
            if (safe.isEmpty()) {
                throw new UnknownHostException("No public IP addresses resolved for " + hostname);
            }
            return safe;
        };
        this.httpClient = new OkHttpClient.Builder()
            .dns(ssrfSafeDns)
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .callTimeout(45, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build();
    }

    private static String generateSessionToken() {
        byte[] bytes = new byte[24];
        new SecureRandom().nextBytes(bytes);
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            int v = b & 0xFF;
            if (v < 16) sb.append('0');
            sb.append(Integer.toHexString(v));
        }
        return sb.toString();
    }

    public synchronized void start() throws IOException {
        if (running.get()) {
            return;
        }
        InetAddress loopback = InetAddress.getByName("127.0.0.1");
        ServerSocket socket = new ServerSocket(0, 32, loopback);
        socket.setReuseAddress(true);
        this.serverSocket = socket;
        this.boundPort = socket.getLocalPort();
        this.running.set(true);
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
            WORKER_CORE_THREADS,
            WORKER_MAX_THREADS,
            30L,
            TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(WORKER_QUEUE_CAPACITY),
            r -> {
                Thread t = new Thread(r, "zenkai-local-proxy-worker");
                t.setDaemon(true);
                return t;
            }
        );
        pool.allowCoreThreadTimeOut(true);
        this.workerPool = pool;
        this.acceptThread = new Thread(this::acceptLoop, "zenkai-local-proxy-accept");
        this.acceptThread.setDaemon(true);
        this.acceptThread.start();
    }

    public synchronized void stop() {
        if (!running.compareAndSet(true, false)) {
            return;
        }
        boundPort = -1;
        ServerSocket sock = serverSocket;
        serverSocket = null;
        if (sock != null) {
            try {
                sock.close();
            } catch (IOException ignored) {
                /* Best-effort shutdown */
            }
        }
        if (workerPool != null) {
            workerPool.shutdownNow();
            workerPool = null;
        }
        try {
            httpClient.dispatcher().cancelAll();
            httpClient.dispatcher().executorService().shutdown();
            httpClient.connectionPool().evictAll();
        } catch (Throwable ignored) {
            /* Best-effort OkHttp cleanup */
        }
    }

    public boolean isRunning() {
        return running.get() && boundPort > 0;
    }

    public int getPort() {
        return boundPort;
    }

    public String getAuthToken() {
        return authToken;
    }

    public String getBaseUrl() {
        int port = boundPort;
        return port > 0 ? ("http://127.0.0.1:" + port) : "";
    }

    private void acceptLoop() {
        while (running.get()) {
            ServerSocket sock = serverSocket;
            if (sock == null || sock.isClosed()) {
                break;
            }
            try {
                Socket client = sock.accept();
                ExecutorService pool = workerPool;
                if (pool != null && !pool.isShutdown()) {
                    try {
                        pool.execute(() -> handleClient(client));
                    } catch (RejectedExecutionException rejected) {
                        closeQuietly(client);
                    }
                } else {
                    closeQuietly(client);
                }
            } catch (IOException e) {
                if (!running.get()) {
                    break;
                }
            }
        }
    }

    private void handleClient(Socket client) {
        try {
            client.setTcpNoDelay(true);
            InputStream in = new BufferedInputStream(client.getInputStream(), 8192);
            OutputStream out = new BufferedOutputStream(client.getOutputStream(), STREAM_BUFFER_BYTES);

            for (int reqNum = 0; reqNum < MAX_KEEP_ALIVE_REQUESTS && running.get(); reqNum += 1) {
                client.setSoTimeout(reqNum == 0 ? 25_000 : KEEP_ALIVE_IDLE_TIMEOUT_MS);

                String requestLine = readAsciiLine(in);
                if (requestLine == null || requestLine.isEmpty()) {
                    return;
                }
                String[] parts = requestLine.split(" ");
                if (parts.length < 2) {
                    writeTextResponse(out, 400, "Bad Request", "Malformed HTTP request line.", false);
                    return;
                }
                String method = parts[0].toUpperCase(Locale.US);
                String rawTarget = parts[1];
                String httpVersion = parts.length >= 3 ? parts[2].toUpperCase(Locale.US) : "HTTP/1.1";

                Map<String, String> reqHeaders = new HashMap<>();
                String headerLine;
                int headerCount = 0;
                while ((headerLine = readAsciiLine(in)) != null && !headerLine.isEmpty()) {
                    headerCount += 1;
                    if (headerCount > 64) {
                        writeTextResponse(out, 431, "Request Header Fields Too Large", "Too many headers.", false);
                        return;
                    }
                    int colon = headerLine.indexOf(':');
                    if (colon > 0) {
                        String name = headerLine.substring(0, colon).trim().toLowerCase(Locale.US);
                        String value = headerLine.substring(colon + 1).trim();
                        reqHeaders.put(name, value);
                    }
                }

                String connHeader = reqHeaders.get("connection");
                boolean clientWantsClose =
                    (connHeader != null && connHeader.toLowerCase(Locale.US).contains("close")) ||
                    ("HTTP/1.0".equals(httpVersion) &&
                        (connHeader == null || !connHeader.toLowerCase(Locale.US).contains("keep-alive")));
                boolean allowKeepAlive = !clientWantsClose && (reqNum + 1 < MAX_KEEP_ALIVE_REQUESTS);

                if ("OPTIONS".equals(method)) {
                    writeCorsPreflight(out, allowKeepAlive);
                    if (!allowKeepAlive) return;
                    continue;
                }

                if (!"GET".equals(method) && !"HEAD".equals(method)) {
                    writeTextResponse(out, 405, "Method Not Allowed", "Only GET, HEAD, and OPTIONS are allowed.", false);
                    return;
                }

                String path = rawTarget;
                String query = "";
                int qIdx = rawTarget.indexOf('?');
                if (qIdx >= 0) {
                    path = rawTarget.substring(0, qIdx);
                    query = rawTarget.substring(qIdx + 1);
                }

                boolean isHead = "HEAD".equals(method);

                if (!"/media".equals(path) && !"/api/media".equals(path)) {
                    writeTextResponse(out, 404, "Not Found", "Unknown proxy endpoint.", allowKeepAlive, isHead);
                    if (!allowKeepAlive) return;
                    continue;
                }

                Map<String, String> params = parseQuery(query);
                String providedToken = params.get("token");
                if (providedToken == null || providedToken.isEmpty()) {
                    providedToken = reqHeaders.get("x-zenkai-proxy-token");
                }
                if (!isValidToken(providedToken)) {
                    writeTextResponse(out, 403, "Forbidden", "Missing or invalid local proxy token.", false, isHead);
                    return;
                }

                String rawUrl = params.get("u");
                boolean rewritePlaylist = "1".equals(params.get("pl"));
                if (!isAllowedTargetUrl(rawUrl, allowLoopbackUpstreamForTest)) {
                    writeTextResponse(out, 400, "Bad Request", "Target URL rejected by SSRF guard.", false, isHead);
                    return;
                }

                // Never forward Range/If-Range when rewriting a playlist so upstream doesn't return a truncated 206.
                String range = rewritePlaylist ? null : reqHeaders.get("range");
                String ifRange = rewritePlaylist ? null : reqHeaders.get("if-range");

                client.setSoTimeout(25_000);
                FetchedUpstream fetched;
                try {
                    fetched = fetchWithRedirects(rawUrl, method, range, ifRange);
                } catch (IOException upstreamErr) {
                    writeTextResponse(out, 502, "Bad Gateway", "Upstream fetch failed.", false, isHead);
                    return;
                }
                if (fetched == null || fetched.response == null) {
                    writeTextResponse(out, 502, "Bad Gateway", "Upstream fetch failed.", false, isHead);
                    return;
                }

                URI finalUri = fetched.finalUri != null ? fetched.finalUri : URI.create(rawUrl);
                try (Response resp = fetched.response) {
                    int status = resp.code();
                    if (!resp.isSuccessful()) {
                        writeTextResponse(out, status, resp.message(), "Upstream returned HTTP " + status, allowKeepAlive, isHead);
                        if (!allowKeepAlive) return;
                        continue;
                    }

                    String contentType = resp.header("Content-Type", "application/octet-stream");
                    if (contentType == null) contentType = "application/octet-stream";

                    String finalPath = finalUri.getPath() != null ? finalUri.getPath() : "";
                    boolean isPlaylistByMeta =
                        rewritePlaylist &&
                        "GET".equals(method) &&
                        (contentType.toLowerCase(Locale.US).contains("mpegurl") ||
                            M3U8_PATH_PATTERN.matcher(finalPath).find());

                    ResponseBody body = resp.body();
                    InputStream bodyStream = null;
                    boolean isPlaylistResponse = isPlaylistByMeta;
                    if (body != null) {
                        bodyStream = body.byteStream();
                        // Sniff #EXTM3U header for extensionless / generic-MIME redirected HLS playlists
                        if (rewritePlaylist && "GET".equals(method) && !isPlaylistResponse) {
                            BufferedInputStream buffered = new BufferedInputStream(bodyStream, STREAM_BUFFER_BYTES);
                            buffered.mark(32);
                            byte[] probe = new byte[32];
                            int probeRead = readUpTo(buffered, probe, probe.length);
                            buffered.reset();
                            bodyStream = buffered;
                            if (looksLikeExtM3uPrefix(probe, probeRead)) {
                                isPlaylistResponse = true;
                            }
                        }
                    }

                    if (isPlaylistResponse && bodyStream != null) {
                        byte[] outBytes = rewritePlaylistStreamBounded(
                            bodyStream,
                            finalUri,
                            getBaseUrl(),
                            authToken,
                            MAX_PLAYLIST_BYTES
                        );
                        if (outBytes == null) {
                            writeTextResponse(out, 413, "Payload Too Large", "Playlist exceeds maximum size.", false, isHead);
                            return;
                        }
                        StringBuilder sb = new StringBuilder(256);
                        sb.append("HTTP/1.1 200 OK\r\n");
                        appendCorsHeaders(sb);
                        sb.append("Content-Type: application/vnd.apple.mpegurl; charset=utf-8\r\n");
                        sb.append("Cache-Control: no-store\r\n");
                        sb.append("Content-Length: ").append(outBytes.length).append("\r\n");
                        appendConnectionHeader(sb, allowKeepAlive);
                        sb.append("\r\n");
                        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
                        out.write(outBytes);
                        out.flush();
                        if (!allowKeepAlive) return;
                        continue;
                    }

                    int outStatus = status == 206 ? 206 : 200;
                    String statusText = outStatus == 206 ? "Partial Content" : "OK";
                    String contentRange = resp.header("Content-Range");
                    String acceptRanges = resp.header("Accept-Ranges");
                    long contentLength = body != null ? body.contentLength() : -1L;
                    boolean keepAliveThisResp = allowKeepAlive && (contentLength >= 0L || "HEAD".equals(method));

                    StringBuilder sb = new StringBuilder(320);
                    sb.append("HTTP/1.1 ").append(outStatus).append(' ').append(statusText).append("\r\n");
                    appendCorsHeaders(sb);
                    sb.append("Content-Type: ").append(sanitizeHeaderValue(contentType)).append("\r\n");
                    if (contentRange != null) {
                        sb.append("Content-Range: ").append(sanitizeHeaderValue(contentRange)).append("\r\n");
                    }
                    if (acceptRanges != null) {
                        sb.append("Accept-Ranges: ").append(sanitizeHeaderValue(acceptRanges)).append("\r\n");
                    } else {
                        sb.append("Accept-Ranges: bytes\r\n");
                    }
                    sb.append("Cache-Control: ").append(outStatus == 206 ? "no-store" : "public, max-age=3600").append("\r\n");
                    if (contentLength >= 0L) {
                        sb.append("Content-Length: ").append(contentLength).append("\r\n");
                    }
                    appendConnectionHeader(sb, keepAliveThisResp);
                    sb.append("\r\n");
                    out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));

                    long streamedBytes = 0L;
                    if (!"HEAD".equals(method) && bodyStream != null) {
                        byte[] buf = new byte[STREAM_BUFFER_BYTES];
                        int read;
                        while ((read = bodyStream.read(buf)) != -1) {
                            out.write(buf, 0, read);
                            streamedBytes += read;
                        }
                    }
                    out.flush();

                    if (!keepAliveThisResp) return;
                    if (!"HEAD".equals(method) && contentLength >= 0L && streamedBytes != contentLength) {
                        return;
                    }
                }
            }
        } catch (Exception ignored) {
            /* Client disconnected, keep-alive timed out, or upstream failed mid-stream */
        } finally {
            closeQuietly(client);
        }
    }

    private static final class FetchedUpstream {
        final Response response;
        final URI finalUri;

        FetchedUpstream(Response response, URI finalUri) {
            this.response = response;
            this.finalUri = finalUri;
        }
    }

    private static int readUpTo(InputStream in, byte[] buf, int maxLen) throws IOException {
        int total = 0;
        while (total < maxLen) {
            int n = in.read(buf, total, maxLen - total);
            if (n == -1) break;
            total += n;
        }
        return total;
    }

    static boolean looksLikeExtM3uPrefix(byte[] bytes, int length) {
        if (bytes == null || length < 7) return false;
        int i = 0;
        // Skip optional UTF-8 BOM (EF BB BF)
        if (length >= 3 &&
            (bytes[0] & 0xFF) == 0xEF &&
            (bytes[1] & 0xFF) == 0xBB &&
            (bytes[2] & 0xFF) == 0xBF) {
            i = 3;
        }
        while (i < length && (bytes[i] == ' ' || bytes[i] == '\t' || bytes[i] == '\r' || bytes[i] == '\n')) {
            i += 1;
        }
        if (length - i < 7) return false;
        return bytes[i] == '#' &&
            bytes[i + 1] == 'E' &&
            bytes[i + 2] == 'X' &&
            bytes[i + 3] == 'T' &&
            bytes[i + 4] == 'M' &&
            bytes[i + 5] == '3' &&
            bytes[i + 6] == 'U';
    }

    private FetchedUpstream fetchWithRedirects(
        String initialUrl,
        String method,
        String range,
        String ifRange
    ) throws IOException {
        FetchedUpstream primary = executeRedirectLoop(initialUrl, method, range, ifRange, true);
        if (primary != null && primary.response != null &&
            (primary.response.code() == 401 || primary.response.code() == 403)) {
            primary.response.close();
            return executeRedirectLoop(initialUrl, method, range, ifRange, false);
        }
        return primary;
    }

    private FetchedUpstream executeRedirectLoop(
        String initialUrl,
        String method,
        String range,
        String ifRange,
        boolean withReferer
    ) throws IOException {
        String current = initialUrl;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
            if (!isAllowedTargetUrl(current, allowLoopbackUpstreamForTest)) {
                throw new IOException("Redirect target blocked by SSRF guard.");
            }
            URI uri = URI.create(current);
            if (!allowLoopbackUpstreamForTest) {
                verifyPublicHostDns(uri.getHost());
            }

            Request.Builder reqBuilder = new Request.Builder()
                .url(current)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "*/*");
            if (withReferer) {
                String referer = refererForHost(uri.getHost(), uri);
                reqBuilder.header("Referer", referer);
                URI refUri = URI.create(referer);
                reqBuilder.header("Origin", refUri.getScheme() + "://" + refUri.getAuthority());
            }
            if (range != null && !range.isEmpty()) {
                reqBuilder.header("Range", range);
            }
            if (ifRange != null && !ifRange.isEmpty()) {
                reqBuilder.header("If-Range", ifRange);
            }
            if ("HEAD".equals(method)) {
                reqBuilder.head();
            } else {
                reqBuilder.get();
            }

            Response resp = httpClient.newCall(reqBuilder.build()).execute();
            int code = resp.code();
            if (code >= 300 && code < 400) {
                String loc = resp.header("Location");
                resp.close();
                if (loc == null || loc.isEmpty()) {
                    throw new IOException("Redirect without Location header.");
                }
                current = uri.resolve(loc).toString();
                continue;
            }
            return new FetchedUpstream(resp, uri);
        }
        throw new IOException("Too many redirects.");
    }

    private void verifyPublicHostDns(String rawHost) throws IOException {
        if (rawHost == null || rawHost.isEmpty()) {
            throw new IOException("Missing upstream host.");
        }
        String hostKey = rawHost.toLowerCase(Locale.US);
        long now = System.currentTimeMillis();
        Long cachedUntil = verifiedPublicHosts.get(hostKey);
        if (cachedUntil != null && cachedUntil > now) {
            return;
        }
        InetAddress[] resolved = InetAddress.getAllByName(rawHost);
        if (resolved == null || resolved.length == 0) {
            throw new IOException("DNS resolution failed.");
        }
        for (InetAddress addr : resolved) {
            if (isPrivateInetAddress(addr)) {
                verifiedPublicHosts.remove(hostKey);
                throw new IOException("Resolved IP blocked by SSRF guard.");
            }
        }
        if (verifiedPublicHosts.size() >= MAX_VERIFIED_HOST_CACHE) {
            verifiedPublicHosts.clear();
        }
        verifiedPublicHosts.put(hostKey, now + VERIFIED_HOST_DNS_TTL_MS);
    }

    private static String refererForHost(String host, URI target) {
        String h = host == null ? "" : host.toLowerCase(Locale.US);
        if (h.endsWith("megaplay.buzz") || h.endsWith("megavid.buzz")) {
            return target.getScheme() + "://" + target.getAuthority() + "/";
        }
        if (h.endsWith("megavid.se")) return "https://megavid.buzz/";
        if (h.endsWith("zokoanime.video") || h.endsWith("dramahot.top") || h.endsWith("drama1.cfd")) {
            return "https://zokoanime.video/";
        }
        if (h.endsWith("xxiku.com")) return "https://player.xxiku.com/";
        if (h.endsWith("kuroko.cc") || h.endsWith("sssrr.org")) return "https://kuroko.cc/";
        if (h.endsWith("vidhawk.buzz")) return "https://vidhawk.buzz/";
        return "https://megaplay.buzz/";
    }

    public boolean isValidToken(String candidate) {
        if (candidate == null || candidate.isEmpty()) return false;
        byte[] expected = authToken.getBytes(StandardCharsets.UTF_8);
        byte[] actual = candidate.getBytes(StandardCharsets.UTF_8);
        return MessageDigest.isEqual(expected, actual);
    }

    public static boolean isPublicTargetUrl(String rawUrl) {
        return isAllowedTargetUrl(rawUrl, false);
    }

    static boolean isAllowedTargetUrl(String rawUrl, boolean allowLoopbackForTest) {
        if (rawUrl == null || rawUrl.isEmpty()) return false;
        URI uri;
        try {
            uri = URI.create(rawUrl.trim());
        } catch (Exception e) {
            return false;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null || host.isEmpty()) return false;

        if (allowLoopbackForTest && "http".equalsIgnoreCase(scheme) && "127.0.0.1".equals(host)) {
            return true;
        }
        if (!"https".equalsIgnoreCase(scheme)) {
            return false;
        }

        String normalized = host.toLowerCase(Locale.US);
        if (normalized.startsWith("[") && normalized.endsWith("]")) {
            normalized = normalized.substring(1, normalized.length() - 1);
        }
        if ("localhost".equals(normalized) || normalized.endsWith(".localhost")) {
            return false;
        }

        // Literal IPv4/IPv6 check without triggering DNS
        if (looksLikeIpLiteral(normalized)) {
            try {
                InetAddress addr = InetAddress.getByName(normalized);
                return !isPrivateInetAddress(addr);
            } catch (Exception e) {
                return false;
            }
        }
        return normalized.contains(".");
    }

    private static boolean looksLikeIpLiteral(String host) {
        if (host.indexOf(':') >= 0) return true;
        for (int i = 0; i < host.length(); i += 1) {
            char c = host.charAt(i);
            if ((c < '0' || c > '9') && c != '.') return false;
        }
        return true;
    }

    /**
     * Full 128-bit IPv6 + IPv4 (including CGNAT 100.64.0.0/10) private/reserved address guard.
     */
    public static boolean isPrivateInetAddress(InetAddress addr) {
        if (addr == null) return true;
        if (addr.isAnyLocalAddress() ||
            addr.isLoopbackAddress() ||
            addr.isLinkLocalAddress() ||
            addr.isSiteLocalAddress() ||
            addr.isMulticastAddress()) {
            return true;
        }
        byte[] raw = addr.getAddress();
        if (addr instanceof Inet4Address || raw.length == 4) {
            return isPrivateIpv4Bytes(raw, 0);
        }
        if (addr instanceof Inet6Address || raw.length == 16) {
            int b0 = raw[0] & 0xFF;
            int b1 = raw[1] & 0xFF;
            // fc00::/7 (ULA)
            if ((b0 & 0xFE) == 0xFC) return true;
            // fe80::/10 (link-local) and fec0::/10 (site-local)
            if (b0 == 0xFE && (b1 & 0xC0) == 0x80) return true;
            if (b0 == 0xFE && (b1 & 0xC0) == 0xC0) return true;
            // ff00::/8 (multicast)
            if (b0 == 0xFF) return true;
            // ::ffff:0:0/96 (IPv4-mapped IPv6)
            boolean isV4Mapped = true;
            for (int i = 0; i < 10; i += 1) {
                if (raw[i] != 0) {
                    isV4Mapped = false;
                    break;
                }
            }
            if (isV4Mapped && (raw[10] & 0xFF) == 0xFF && (raw[11] & 0xFF) == 0xFF) {
                return isPrivateIpv4Bytes(raw, 12);
            }
            // 64:ff9b::/96 (NAT64)
            if (b0 == 0x00 && b1 == 0x64 && (raw[2] & 0xFF) == 0xFF && (raw[3] & 0xFF) == 0x9B) {
                return isPrivateIpv4Bytes(raw, 12);
            }
            // 2002::/16 (6to4)
            if (b0 == 0x20 && b1 == 0x02) {
                return isPrivateIpv4Bytes(raw, 2);
            }
            // 2001:db8::/32 (documentation)
            if (b0 == 0x20 && b1 == 0x01 && (raw[2] & 0xFF) == 0x0D && (raw[3] & 0xFF) == 0xB8) {
                return true;
            }
        }
        return false;
    }

    private static boolean isPrivateIpv4Bytes(byte[] raw, int offset) {
        int a = raw[offset] & 0xFF;
        int b = raw[offset + 1] & 0xFF;
        if (a == 0 || a == 10 || a == 127) return true;
        // 100.64.0.0/10 CGNAT (RFC 6598)
        if (a == 100 && b >= 64 && b <= 127) return true;
        if (a == 169 && b == 254) return true;
        if (a == 172 && b >= 16 && b <= 31) return true;
        if (a == 192 && b == 168) return true;
        if (a == 198 && (b == 18 || b == 19)) return true;
        if (a >= 224) return true;
        return false;
    }

    public static String rewritePlaylistForLocalProxy(
        String playlistText,
        URI baseUri,
        String proxyBaseUrl,
        String token
    ) {
        String[] lines = playlistText.split("\\r?\\n", -1);
        StringBuilder out = new StringBuilder(playlistText.length() + 256);
        boolean expectStreamInfUri = false;
        for (int i = 0; i < lines.length; i += 1) {
            if (i > 0) out.append('\n');
            String line = lines[i];
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                out.append(line);
                continue;
            }
            if (trimmed.startsWith("#")) {
                if (STREAM_INF_PATTERN.matcher(trimmed).find()) {
                    expectStreamInfUri = true;
                }
                boolean isPlaylistTag = PLAYLIST_TAG_PATTERN.matcher(trimmed).find();
                boolean isAssetOnlyTag = ASSET_ONLY_TAG_PATTERN.matcher(trimmed).find();
                Matcher m = URI_ATTR_PATTERN.matcher(line);
                StringBuffer sb = new StringBuffer();
                while (m.find()) {
                    String rawRef = m.group(1);
                    String proxied = buildProxyUrl(baseUri, rawRef, proxyBaseUrl, token, isPlaylistTag, !isAssetOnlyTag);
                    m.appendReplacement(sb, Matcher.quoteReplacement("URI=\"" + proxied + "\""));
                }
                m.appendTail(sb);
                out.append(sb);
                continue;
            }
            boolean isVariant = expectStreamInfUri;
            expectStreamInfUri = false;
            out.append(buildProxyUrl(baseUri, trimmed, proxyBaseUrl, token, isVariant, true));
        }
        return out.toString();
    }

    private static byte[] rewritePlaylistStreamBounded(
        InputStream bodyStream,
        URI baseUri,
        String proxyBaseUrl,
        String token,
        int maxInputBytes
    ) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(4096);
        BufferedReader reader = new BufferedReader(new InputStreamReader(bodyStream, StandardCharsets.UTF_8), 8192);
        boolean expectStreamInfUri = false;
        int totalReadBytes = 0;
        boolean firstLine = true;
        String line;
        while ((line = reader.readLine()) != null) {
            totalReadBytes += line.length() + 1;
            if (totalReadBytes > maxInputBytes) {
                return null;
            }
            if (!firstLine) {
                out.write('\n');
            }
            firstLine = false;
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                out.write(line.getBytes(StandardCharsets.UTF_8));
                continue;
            }
            if (trimmed.startsWith("#")) {
                if (STREAM_INF_PATTERN.matcher(trimmed).find()) {
                    expectStreamInfUri = true;
                }
                boolean isPlaylistTag = PLAYLIST_TAG_PATTERN.matcher(trimmed).find();
                boolean isAssetOnlyTag = ASSET_ONLY_TAG_PATTERN.matcher(trimmed).find();
                Matcher m = URI_ATTR_PATTERN.matcher(line);
                StringBuffer sb = new StringBuffer();
                while (m.find()) {
                    String rawRef = m.group(1);
                    String proxied = buildProxyUrl(baseUri, rawRef, proxyBaseUrl, token, isPlaylistTag, !isAssetOnlyTag);
                    m.appendReplacement(sb, Matcher.quoteReplacement("URI=\"" + proxied + "\""));
                }
                m.appendTail(sb);
                out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
                continue;
            }
            boolean isVariant = expectStreamInfUri;
            expectStreamInfUri = false;
            String rewrittenLine = buildProxyUrl(baseUri, trimmed, proxyBaseUrl, token, isVariant, true);
            out.write(rewrittenLine.getBytes(StandardCharsets.UTF_8));
        }
        return out.toByteArray();
    }

    private static String buildProxyUrl(
        URI baseUri,
        String rawRef,
        String proxyBaseUrl,
        String token,
        boolean forcePlaylist,
        boolean allowExtension
    ) {
        if (rawRef == null) return "";
        String lowerRef = rawRef.trim().toLowerCase(Locale.US);
        // Never wrap inline data: or FairPlay skd: key URIs in HTTP proxy URLs.
        if (lowerRef.startsWith("data:") || lowerRef.startsWith("skd:")) {
            return rawRef;
        }
        try {
            URI resolved = baseUri.resolve(rawRef);
            String path = resolved.getPath();
            boolean isPlaylist =
                forcePlaylist || (allowExtension && path != null && M3U8_PATH_PATTERN.matcher(path).find());
            String encodedTarget = URLEncoder.encode(resolved.toString(), "UTF-8");
            return proxyBaseUrl +
                "/media?token=" + token +
                (isPlaylist ? "&pl=1&u=" : "&u=") +
                encodedTarget;
        } catch (Exception e) {
            return rawRef;
        }
    }

    private static void appendCorsHeaders(StringBuilder sb) {
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
        sb.append("Access-Control-Allow-Headers: Range, If-Range, X-Zenkai-Proxy-Token\r\n");
        sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n");
    }

    private static void appendConnectionHeader(StringBuilder sb, boolean keepAlive) {
        if (keepAlive) {
            sb.append("Connection: keep-alive\r\n");
            sb.append("Keep-Alive: timeout=3, max=").append(MAX_KEEP_ALIVE_REQUESTS).append("\r\n");
        } else {
            sb.append("Connection: close\r\n");
        }
    }

    private static void writeCorsPreflight(OutputStream out, boolean keepAlive) throws IOException {
        StringBuilder sb = new StringBuilder(256);
        sb.append("HTTP/1.1 204 No Content\r\n");
        appendCorsHeaders(sb);
        sb.append("Access-Control-Max-Age: 86400\r\n");
        sb.append("Content-Length: 0\r\n");
        appendConnectionHeader(sb, keepAlive);
        sb.append("\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static void writeTextResponse(
        OutputStream out,
        int status,
        String reason,
        String bodyText,
        boolean keepAlive
    ) throws IOException {
        writeTextResponse(out, status, reason, bodyText, keepAlive, false);
    }

    private static void writeTextResponse(
        OutputStream out,
        int status,
        String reason,
        String bodyText,
        boolean keepAlive,
        boolean headOnly
    ) throws IOException {
        byte[] body = bodyText.getBytes(StandardCharsets.UTF_8);
        StringBuilder sb = new StringBuilder(256);
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        appendCorsHeaders(sb);
        sb.append("Content-Type: text/plain; charset=utf-8\r\n");
        sb.append("Cache-Control: no-store\r\n");
        sb.append("Content-Length: ").append(body.length).append("\r\n");
        appendConnectionHeader(sb, keepAlive);
        sb.append("\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        if (!headOnly) {
            out.write(body);
        }
        out.flush();
    }

    private static String sanitizeHeaderValue(String value) {
        return value.replace("\r", "").replace("\n", "");
    }

    private static String readAsciiLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(128);
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') {
                break;
            }
            if (b != '\r') {
                buf.write(b);
                if (buf.size() > MAX_HEADER_LINE_BYTES) {
                    throw new IOException("Header line too long.");
                }
            }
        }
        if (b == -1 && buf.size() == 0) {
            return null;
        }
        return new String(buf.toByteArray(), StandardCharsets.US_ASCII);
    }

    private static byte[] readBoundedBytes(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(8192);
        byte[] chunk = new byte[8192];
        int total = 0;
        int read;
        while ((read = in.read(chunk)) != -1) {
            total += read;
            if (total > maxBytes) {
                return null;
            }
            out.write(chunk, 0, read);
        }
        return out.toByteArray();
    }

    private static Map<String, String> parseQuery(String query) {
        Map<String, String> map = new HashMap<>();
        if (query == null || query.isEmpty()) return map;
        String[] pairs = query.split("&");
        for (String pair : pairs) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            try {
                if (eq >= 0) {
                    String k = URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                    String v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                    map.put(k, v);
                } else {
                    map.put(URLDecoder.decode(pair, "UTF-8"), "");
                }
            } catch (Exception ignored) {
                /* Skip malformed query component */
            }
        }
        return map;
    }

    private static void closeQuietly(Socket socket) {
        if (socket == null) return;
        try {
            socket.close();
        } catch (IOException ignored) {
            /* Ignore close errors */
        }
    }
}
