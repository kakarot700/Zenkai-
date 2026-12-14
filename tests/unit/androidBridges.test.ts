import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  getNativeNotificationPermission,
  isNativeNotificationsAvailable,
  requestNativeNotificationPermission,
  showNativeNotification,
} from "../../src/lib/androidNotifications";
import {
  checkNativeSpeechAvailable,
  describeVoiceError,
  isNativeSpeechAvailable,
  listenNativeSpeech,
} from "../../src/lib/androidSpeech";
import { saveBlobNative } from "../../src/lib/androidDownloader";

const originalWindow = globalThis.window;

function installMockCapacitor(plugins: Record<string, unknown>) {
  (globalThis as unknown as { window: unknown }).window = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: plugins,
    },
  };
}

afterEach(() => {
  (globalThis as unknown as { window: unknown }).window = originalWindow;
});

describe("androidNotifications bridge", () => {
  it("returns unsupported when running outside Capacitor Android", async () => {
    (globalThis as unknown as { window: unknown }).window = {};
    assert.equal(isNativeNotificationsAvailable(), false);
    assert.equal(await getNativeNotificationPermission(), "unsupported");
    assert.equal(await showNativeNotification({ title: "Hi", body: "Body" }), false);
  });

  it("routes permission checks, requests, and showNotification to ZenkaiNotifications", async () => {
    const shown: Array<{ title: string; body: string; tag?: string }> = [];
    installMockCapacitor({
      ZenkaiNotifications: {
        checkPermission: async () => ({ permission: "default" }),
        requestPermission: async () => ({ permission: "granted" }),
        showNotification: async (opts: { title: string; body: string; tag?: string }) => {
          shown.push(opts);
          return { ok: true, id: 42 };
        },
      },
    });

    assert.equal(isNativeNotificationsAvailable(), true);
    assert.equal(await getNativeNotificationPermission(), "default");
    assert.equal(await requestNativeNotificationPermission(), "granted");
    assert.equal(
      await showNativeNotification({ title: "Blue Box", body: "Ep 2 is out", tag: "bb-2" }),
      true
    );
    assert.deepEqual(shown, [{ title: "Blue Box", body: "Ep 2 is out", tag: "bb-2" }]);
  });
});

describe("androidSpeech bridge & Web Speech errors", () => {
  it("invokes ZenkaiSpeech and trims recognized transcripts", async () => {
    installMockCapacitor({
      ZenkaiSpeech: {
        isAvailable: async () => ({ available: true }),
        startListening: async () => ({ transcript: "  Frieren  ", cancelled: false }),
      },
    });

    assert.equal(isNativeSpeechAvailable(), true);
    assert.equal(await checkNativeSpeechAvailable(), true);
    const result = await listenNativeSpeech({ language: "en-US" });
    assert.deepEqual(result, { transcript: "Frieren", cancelled: false });
  });

  it("treats empty or cancelled results gracefully", async () => {
    installMockCapacitor({
      ZenkaiSpeech: {
        isAvailable: async () => ({ available: true }),
        startListening: async () => ({ transcript: "", cancelled: true }),
      },
    });
    const result = await listenNativeSpeech();
    assert.deepEqual(result, { transcript: "", cancelled: true });
  });

  it("maps Web Speech error codes to human-readable messages", () => {
    assert.equal(describeVoiceError("aborted"), null);
    assert.match(describeVoiceError("not-allowed") ?? "", /Microphone permission/i);
    assert.match(describeVoiceError("no-speech") ?? "", /Didn't catch/i);
    assert.match(describeVoiceError("audio-capture") ?? "", /No microphone/i);
    assert.match(describeVoiceError("network") ?? "", /connect/i);
    assert.match(describeVoiceError("unknown-code") ?? "", /unavailable/i);
  });
});

describe("androidDownloader pipelined chunk streaming", () => {
  it("streams multi-chunk blobs in order with monotonic progress", async () => {
    const chunks: string[] = [];
    const progress: number[] = [];
    installMockCapacitor({
      ZenkaiDownloader: {
        downloadUrl: async () => ({ downloadId: 1, filename: "ep.mp4" }),
        beginFile: async () => ({ sessionId: "sess-1", filename: "ep.mp4" }),
        appendChunk: async ({ data }: { sessionId: string; data: string }) => {
          chunks.push(data);
          return { bytesWritten: chunks.length * 1024 };
        },
        finishFile: async () => ({ filename: "ep.mp4", bytes: 4_500_000, location: "Downloads/ep.mp4" }),
        abortFile: async () => undefined,
      },
    });

    // 4.5 MB blob spans 3 chunks at 2 MB chunk size
    const bytes = new Uint8Array(4_500_000);
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i & 0xff;
    const blob = new Blob([bytes], { type: "video/mp4" });

    const out = await saveBlobNative(blob, "ep.mp4", {
      onProgress: (pct) => {
        progress.push(pct);
      },
    });
    assert.ok(out, "expected native save result");
    assert.equal(out.filename, "ep.mp4");
    assert.equal(chunks.length, 3);
    assert.equal(progress[progress.length - 1], 100);
    for (let i = 1; i < progress.length; i++) {
      assert.ok(progress[i] >= progress[i - 1], "progress must be monotonically non-decreasing");
    }
  });
});
