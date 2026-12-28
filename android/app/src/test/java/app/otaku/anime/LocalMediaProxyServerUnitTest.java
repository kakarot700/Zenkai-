package app.otaku.anime;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

public class LocalMediaProxyServerUnitTest {

    private LocalMediaProxyServer proxy;
    private ServerSocket mockUpstream;
    private Thread mockUpstreamThread;
    private volatile boolean upstreamRunning = true;

    @Before
    public void setUp() throws Exception {
        proxy = new LocalMediaProxyServer(true);
        proxy.start();

        mockUpstream = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        mockUpstreamThread = new Thread(() -> {
            while (upstreamRunning) {
                try (Socket s = mockUpstream.accept()) {
                    BufferedReader reader = new BufferedReader(
                        new InputStreamReader(s.getInputStream(), StandardCharsets.US_ASCII)
                    );
                    String reqLine = reader.readLine();
                    String rangeHeader = null;
                    String line;
                    while ((line = reader.readLine()) != null && !line.isEmpty()) {
                        if (line.toLowerCase().startsWith("range:")) {
                            rangeHeader = line.substring(6).trim();
                        }
                    }
                    OutputStream out = s.getOutputStream();
                    if (reqLine != null && reqLine.contains("/redirect-playlist")) {
                        String resp =
                            "HTTP/1.1 302 Found\r\n" +
                            "Location: /edge/v2/stream\r\n" +
                            "Content-Length: 0\r\n\r\n";
                        out.write(resp.getBytes(StandardCharsets.US_ASCII));
                    } else if (reqLine != null && reqLine.contains("/edge/v2/stream")) {
                        String body = "#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n";
                        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                        String resp =
                            "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: application/octet-stream\r\n" +
                            "Content-Length: " + bytes.length + "\r\n\r\n";
                        out.write(resp.getBytes(StandardCharsets.US_ASCII));
                        out.write(bytes);
                    } else if (reqLine != null && reqLine.contains("/playlist.m3u8")) {
                        String body = "#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n";
                        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                        String resp =
                            "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: application/vnd.apple.mpegurl\r\n" +
                            "Content-Length: " + bytes.length + "\r\n\r\n";
                        out.write(resp.getBytes(StandardCharsets.US_ASCII));
                        out.write(bytes);
                    } else if (rangeHeader != null && rangeHeader.equals("bytes=0-3")) {
                        byte[] slice = "ABCD".getBytes(StandardCharsets.US_ASCII);
                        String resp =
                            "HTTP/1.1 206 Partial Content\r\n" +
                            "Content-Type: video/mp2t\r\n" +
                            "Content-Range: bytes 0-3/10\r\n" +
                            "Accept-Ranges: bytes\r\n" +
                            "Content-Length: " + slice.length + "\r\n\r\n";
                        out.write(resp.getBytes(StandardCharsets.US_ASCII));
                        out.write(slice);
                    } else {
                        byte[] full = "ABCDEFGHIJ".getBytes(StandardCharsets.US_ASCII);
                        String resp =
                            "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: video/mp2t\r\n" +
                            "Accept-Ranges: bytes\r\n" +
                            "Content-Length: " + full.length + "\r\n\r\n";
                        out.write(resp.getBytes(StandardCharsets.US_ASCII));
                        out.write(full);
                    }
                    out.flush();
                } catch (Exception ignored) {
                    if (!upstreamRunning) break;
                }
            }
        });
        mockUpstreamThread.setDaemon(true);
        mockUpstreamThread.start();
    }

    @After
    public void tearDown() throws Exception {
        upstreamRunning = false;
        if (mockUpstream != null) mockUpstream.close();
        if (proxy != null) proxy.stop();
    }

    @Test
    public void rejectsPrivateIpv4CgnatAndIpv6Addresses() throws Exception {
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("http://cdn.example.com/a.ts"));
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("https://localhost/a.ts"));
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("https://127.0.0.1/a.ts"));
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("https://10.0.0.1/a.ts"));
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("https://100.64.0.1/a.ts"));
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("https://100.127.255.254/a.ts"));
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("https://169.254.169.254/latest"));
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("https://[::1]/a.ts"));
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("https://[::ffff:127.0.0.1]/a.ts"));
        assertFalse(LocalMediaProxyServer.isPublicTargetUrl("https://[fd12:3456::1]/a.ts"));
        assertTrue(LocalMediaProxyServer.isPublicTargetUrl("https://cdn.example.com/seg.ts"));
        assertTrue(LocalMediaProxyServer.isPublicTargetUrl("https://1.1.1.1/seg.ts"));

        assertTrue(LocalMediaProxyServer.isPrivateInetAddress(InetAddress.getByName("100.64.12.34")));
        assertTrue(LocalMediaProxyServer.isPrivateInetAddress(InetAddress.getByName("fc00::1")));
        assertFalse(LocalMediaProxyServer.isPrivateInetAddress(InetAddress.getByName("8.8.8.8")));
    }

    @Test
    public void requiresValidSessionTokenAndServesCorsPreflight() throws Exception {
        String target = "http://127.0.0.1:" + mockUpstream.getLocalPort() + "/seg.ts";
        URL badUrl = new URL(proxy.getBaseUrl() + "/media?token=wrong&u=" + URLEncoder.encode(target, "UTF-8"));
        HttpURLConnection badConn = (HttpURLConnection) badUrl.openConnection();
        badConn.setRequestMethod("GET");
        assertEquals(403, badConn.getResponseCode());
        assertEquals("*", badConn.getHeaderField("Access-Control-Allow-Origin"));
        badConn.disconnect();

        URL optUrl = new URL(proxy.getBaseUrl() + "/media");
        HttpURLConnection optConn = (HttpURLConnection) optUrl.openConnection();
        optConn.setRequestMethod("OPTIONS");
        assertEquals(204, optConn.getResponseCode());
        assertEquals("*", optConn.getHeaderField("Access-Control-Allow-Origin"));
        optConn.disconnect();
    }

    @Test
    public void forwardsRange206AndRewritesPlaylists() throws Exception {
        String segTarget = "http://127.0.0.1:" + mockUpstream.getLocalPort() + "/seg.ts";
        URL rangeUrl = new URL(
            proxy.getBaseUrl() + "/media?token=" + proxy.getAuthToken() +
            "&u=" + URLEncoder.encode(segTarget, "UTF-8")
        );
        HttpURLConnection conn = (HttpURLConnection) rangeUrl.openConnection();
        conn.setRequestMethod("GET");
        conn.setRequestProperty("Range", "bytes=0-3");
        assertEquals(206, conn.getResponseCode());
        assertEquals("bytes 0-3/10", conn.getHeaderField("Content-Range"));
        assertEquals("*", conn.getHeaderField("Access-Control-Allow-Origin"));
        try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.US_ASCII))) {
            assertEquals("ABCD", br.readLine());
        }
        conn.disconnect();

        String plTarget = "http://127.0.0.1:" + mockUpstream.getLocalPort() + "/playlist.m3u8";
        URL plUrl = new URL(
            proxy.getBaseUrl() + "/media?token=" + proxy.getAuthToken() +
            "&pl=1&u=" + URLEncoder.encode(plTarget, "UTF-8")
        );
        HttpURLConnection plConn = (HttpURLConnection) plUrl.openConnection();
        plConn.setRequestMethod("GET");
        assertEquals(200, plConn.getResponseCode());
        StringBuilder body = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(plConn.getInputStream(), StandardCharsets.UTF_8))) {
            String l;
            while ((l = br.readLine()) != null) {
                body.append(l).append('\n');
            }
        }
        plConn.disconnect();
        String rewritten = body.toString();
        assertNotNull(rewritten);
        assertTrue(rewritten.contains(proxy.getBaseUrl() + "/media?token=" + proxy.getAuthToken()));
        assertTrue(rewritten.contains("seg0.ts"));

        // Direct helper check for HTTPS base URI
        String staticRewritten = LocalMediaProxyServer.rewritePlaylistForLocalProxy(
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n720p/index.m3u8\n",
            URI.create("https://cdn.example.com/hls/master.m3u8"),
            "http://127.0.0.1:45678",
            "tok123"
        );
        assertTrue(staticRewritten.contains("http://127.0.0.1:45678/media?token=tok123&pl=1&u="));
    }

    @Test
    public void rewritesRedirectedExtensionlessPlaylistAgainstFinalUri() throws Exception {
        String redirectTarget = "http://127.0.0.1:" + mockUpstream.getLocalPort() + "/redirect-playlist";
        URL plUrl = new URL(
            proxy.getBaseUrl() + "/media?token=" + proxy.getAuthToken() +
            "&pl=1&u=" + URLEncoder.encode(redirectTarget, "UTF-8")
        );
        HttpURLConnection conn = (HttpURLConnection) plUrl.openConnection();
        conn.setRequestMethod("GET");
        assertEquals(200, conn.getResponseCode());
        StringBuilder body = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
            String l;
            while ((l = br.readLine()) != null) {
                body.append(l).append('\n');
            }
        }
        conn.disconnect();
        String rewritten = body.toString();
        String expectedEncodedSeg = URLEncoder.encode(
            "http://127.0.0.1:" + mockUpstream.getLocalPort() + "/edge/v2/seg0.ts",
            "UTF-8"
        );
        assertTrue(
            "Expected relative segment to resolve against redirected /edge/v2/ URI, got: " + rewritten,
            rewritten.contains(expectedEncodedSeg)
        );
    }

    @Test
    public void reusesTcpSocketAcrossSequentialKeepAliveRequests() throws Exception {
        String segTarget = "http://127.0.0.1:" + mockUpstream.getLocalPort() + "/seg.ts";
        String path = "/media?token=" + proxy.getAuthToken() + "&u=" + URLEncoder.encode(segTarget, "UTF-8");

        try (Socket sock = new Socket("127.0.0.1", proxy.getPort())) {
            sock.setSoTimeout(5_000);
            OutputStream out = sock.getOutputStream();
            BufferedReader in = new BufferedReader(
                new InputStreamReader(sock.getInputStream(), StandardCharsets.US_ASCII)
            );

            // Request 1: HTTP/1.1 keep-alive
            String req1 =
                "GET " + path + " HTTP/1.1\r\n" +
                "Host: 127.0.0.1:" + proxy.getPort() + "\r\n" +
                "Connection: keep-alive\r\n\r\n";
            out.write(req1.getBytes(StandardCharsets.US_ASCII));
            out.flush();

            String status1 = in.readLine();
            assertNotNull(status1);
            assertTrue("Expected 200 on first keep-alive request, got: " + status1, status1.contains("200 OK"));
            boolean sawKeepAlive = false;
            int len1 = -1;
            String h;
            while ((h = in.readLine()) != null && !h.isEmpty()) {
                String lower = h.toLowerCase();
                if (lower.startsWith("connection:") && lower.contains("keep-alive")) {
                    sawKeepAlive = true;
                } else if (lower.startsWith("content-length:")) {
                    len1 = Integer.parseInt(h.substring(15).trim());
                }
            }
            assertTrue("Expected Connection: keep-alive response header", sawKeepAlive);
            assertEquals(10, len1);
            char[] body1 = new char[len1];
            int read1 = 0;
            while (read1 < len1) {
                int n = in.read(body1, read1, len1 - read1);
                assertTrue(n > 0);
                read1 += n;
            }
            assertEquals("ABCDEFGHIJ", new String(body1));

            // Request 2 on the exact same TCP socket with Range + Connection: close
            String req2 =
                "GET " + path + " HTTP/1.1\r\n" +
                "Host: 127.0.0.1:" + proxy.getPort() + "\r\n" +
                "Range: bytes=0-3\r\n" +
                "Connection: close\r\n\r\n";
            out.write(req2.getBytes(StandardCharsets.US_ASCII));
            out.flush();

            String status2 = in.readLine();
            assertNotNull(status2);
            assertTrue("Expected 206 on second pipelined/reused request, got: " + status2, status2.contains("206 Partial Content"));
            int len2 = -1;
            while ((h = in.readLine()) != null && !h.isEmpty()) {
                if (h.toLowerCase().startsWith("content-length:")) {
                    len2 = Integer.parseInt(h.substring(15).trim());
                }
            }
            assertEquals(4, len2);
            char[] body2 = new char[len2];
            int read2 = 0;
            while (read2 < len2) {
                int n = in.read(body2, read2, len2 - read2);
                assertTrue(n > 0);
                read2 += n;
            }
            assertEquals("ABCD", new String(body2));
        }
    }
}
