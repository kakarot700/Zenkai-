// ─────────────────────────────────────────────────────────────
//  Tier 3 Service Worker ReadableStream Download Pipe
//
//  Handles `/sw-download/:id` fetch requests by streaming chunks
//  pushed from the page over a MessagePort directly into a browser
//  download response with zero full-file RAM buffering.
//  Written in Chrome 64+ compatible ES6 syntax (no optional chaining
//  or nullish coalescing).
// ─────────────────────────────────────────────────────────────

(function () {
  var streams = new Map();
  var STALE_STREAM_MS = 60000;

  function closePort(port) {
    if (!port) return;
    try {
      port.onmessage = null;
      port.close();
    } catch (_e) {
      // ignore
    }
  }

  function pruneStaleStreams() {
    var now = Date.now();
    streams.forEach(function (entry, key) {
      if (now - entry.createdAt > STALE_STREAM_MS) {
        streams.delete(key);
        closePort(entry.port);
      }
    });
  }

  function sanitizeFilename(name) {
    return String(name || "episode.mp4")
      .replace(/["\\\r\n]/g, "_")
      .slice(0, 180);
  }

  self.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.type !== "SW_DOWNLOAD_REGISTER" || !data.id) return;
    var port = event.ports && event.ports[0];
    if (!port) return;

    pruneStaleStreams();
    var id = String(data.id);
    var prev = streams.get(id);
    if (prev && prev.port) closePort(prev.port);

    streams.set(id, {
      filename: sanitizeFilename(data.filename),
      mimeType: String(data.mimeType || "video/mp4"),
      totalBytes: typeof data.totalBytes === "number" && data.totalBytes > 0 ? data.totalBytes : null,
      port: port,
      createdAt: Date.now(),
    });

    port.postMessage({ type: "SW_DOWNLOAD_READY", id: id });
  });

  self.addEventListener("fetch", function (event) {
    var url;
    try {
      url = new URL(event.request.url);
    } catch (_e) {
      return;
    }
    if (url.pathname.indexOf("/sw-download/") !== 0) return;

    pruneStaleStreams();
    var id = decodeURIComponent(url.pathname.slice("/sw-download/".length));
    var entry = streams.get(id);
    if (!entry) {
      event.respondWith(
        new Response("Download stream not found or expired.", {
          status: 404,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        })
      );
      return;
    }

    streams.delete(id);
    var port = entry.port;

    var body = new ReadableStream({
      start: function (controller) {
        port.onmessage = function (msgEvent) {
          var msg = msgEvent.data;
          if (!msg || !msg.type) return;
          if (msg.type === "chunk" && msg.data) {
            var bytes = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
            try {
              controller.enqueue(bytes);
            } catch (_enqueueErr) {
              closePort(port);
              return;
            }
            try {
              port.postMessage({ type: "ack" });
            } catch (_e) {
              closePort(port);
            }
          } else if (msg.type === "end") {
            try {
              controller.close();
            } catch (_e) {
              // already closed
            }
            closePort(port);
          } else if (msg.type === "abort") {
            try {
              controller.error(new Error(msg.reason || "Download aborted"));
            } catch (_e) {
              // already errored
            }
            closePort(port);
          }
        };
        try {
          port.postMessage({ type: "SW_DOWNLOAD_FETCHED", id: id });
        } catch (_e) {
          closePort(port);
        }
      },
      cancel: function () {
        try {
          port.postMessage({ type: "cancel" });
        } catch (_e) {
          // ignore
        }
        closePort(port);
      },
    });

    var headers = {
      "Content-Type": entry.mimeType,
      "Content-Disposition": 'attachment; filename="' + entry.filename + '"',
      "Cache-Control": "no-store",
    };
    if (entry.totalBytes !== null) {
      headers["Content-Length"] = String(entry.totalBytes);
    }

    event.respondWith(new Response(body, { status: 200, headers: headers }));
  });
})();
