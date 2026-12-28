import test from "node:test";
import assert from "node:assert/strict";
import {
  detectPictureInPictureMode,
  isVideoInPictureInPicture,
  mountPipSubtitleTrack,
  toggleVideoPictureInPicture,
  type PipDocumentLike,
  type PipTrackElementLike,
  type PipTrackHostLike,
  type PipVideoLike,
} from "../../src/hooks/usePictureInPicture";
import { parseVttCues } from "../../src/lib/subtitles";
import {
  ANDROID_PIP_DATA_ATTR,
  ANDROID_PIP_MODE_EVENT,
  ANDROID_PIP_ROOT_CLASS,
  applyAndroidPipDocumentState,
  isAndroidPipActive,
  isAndroidPipEligibleRoute,
  resolveCurrentRoutePathname,
  subscribeAndroidPipMode,
  syncAndroidPipState,
  type AndroidPipBridgeWindow,
  type AndroidPipDocumentLike,
} from "../../src/lib/androidPipBridge";

test("detectPictureInPictureMode handles standard browsers, iOS Safari, Capacitor Android WebView, and unsupported engines", () => {
  const standardVideo: PipVideoLike = {
    disablePictureInPicture: false,
    requestPictureInPicture: () => Promise.resolve(),
  };
  const standardDoc: PipDocumentLike = {
    pictureInPictureEnabled: true,
  };

  assert.equal(
    detectPictureInPictureMode(standardVideo, standardDoc, {}),
    "standard",
    "detects standard Picture-in-Picture API"
  );

  assert.equal(
    detectPictureInPictureMode({ ...standardVideo, disablePictureInPicture: true }, standardDoc, {}),
    "none",
    "respects video.disablePictureInPicture"
  );

  // iOS Safari webkit presentation mode fallback
  const iosVideo: PipVideoLike = {
    webkitSupportsPresentationMode: (mode) => mode === "picture-in-picture",
    webkitSetPresentationMode: () => undefined,
  };
  assert.equal(
    detectPictureInPictureMode(iosVideo, { pictureInPictureEnabled: false }, {}),
    "webkit",
    "detects iOS Safari webkitSupportsPresentationMode fallback"
  );

  // Capacitor Android WebView is safely disabled even if document reports pictureInPictureEnabled
  const capAndroidWin = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
    },
  };
  assert.equal(
    detectPictureInPictureMode(standardVideo, standardDoc, capAndroidWin),
    "none",
    "disables PiP safely in Capacitor Android WebView"
  );

  // Legacy / unsupported WebView
  assert.equal(
    detectPictureInPictureMode({}, {}, {}),
    "none",
    "returns none on unsupported engines"
  );
});

test("toggleVideoPictureInPicture invokes standard and iOS Safari APIs synchronously and detects active PiP state", () => {
  const calls: string[] = [];
  const doc: PipDocumentLike = {
    pictureInPictureEnabled: true,
    pictureInPictureElement: null,
    exitPictureInPicture: () => {
      calls.push("exitStandard");
      doc.pictureInPictureElement = null;
      return Promise.resolve();
    },
  };
  const video: PipVideoLike = {
    requestPictureInPicture: () => {
      calls.push("enterStandard");
      doc.pictureInPictureElement = video;
      return Promise.resolve();
    },
  };

  assert.equal(isVideoInPictureInPicture(video, doc), false);
  assert.equal(toggleVideoPictureInPicture(video, "standard", doc), true);
  assert.deepEqual(calls, ["enterStandard"]);
  assert.equal(isVideoInPictureInPicture(video, doc), true);

  assert.equal(toggleVideoPictureInPicture(video, "standard", doc), true);
  assert.deepEqual(calls, ["enterStandard", "exitStandard"]);
  assert.equal(isVideoInPictureInPicture(video, doc), false);

  // iOS Safari path
  const webkitCalls: string[] = [];
  const iosVideo: PipVideoLike = {
    webkitPresentationMode: "inline",
    webkitSupportsPresentationMode: (m) => m === "picture-in-picture",
    webkitSetPresentationMode: (mode) => {
      webkitCalls.push(mode);
      iosVideo.webkitPresentationMode = mode;
    },
  };

  assert.equal(isVideoInPictureInPicture(iosVideo, {}), false);
  assert.equal(toggleVideoPictureInPicture(iosVideo, "webkit", {}), true);
  assert.deepEqual(webkitCalls, ["picture-in-picture"]);
  assert.equal(isVideoInPictureInPicture(iosVideo, {}), true);

  assert.equal(toggleVideoPictureInPicture(iosVideo, "webkit", {}), true);
  assert.deepEqual(webkitCalls, ["picture-in-picture", "inline"]);
  assert.equal(isVideoInPictureInPicture(iosVideo, {}), false);
});

test("mountPipSubtitleTrack attaches a Blob-backed showing <track> and disables, removes, and revokes on cleanup", async () => {
  const cues = parseVttCues(`WEBVTT

00:00:05.000 --> 00:00:08.000
<i>Hello from local upload</i>
`);

  const createdBlobs: Blob[] = [];
  const revokedUrls: string[] = [];
  const appended: PipTrackElementLike[] = [];
  let removed = false;

  const trackEl: PipTrackElementLike = {
    kind: "",
    label: "",
    default: false,
    src: "",
    track: { mode: "disabled" },
    setAttribute: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    remove: () => {
      removed = true;
    },
  };

  const host: PipTrackHostLike = {
    appendChild: (node) => {
      appended.push(node);
      return node;
    },
  };

  const cleanup = mountPipSubtitleTrack(host, cues, 1.5, "English (Local)", {
    createTrackElement: () => trackEl,
    createObjectURL: (blob) => {
      createdBlobs.push(blob);
      return "blob:zenkai-pip-1";
    },
    revokeObjectURL: (url) => {
      revokedUrls.push(url);
    },
  });

  assert.ok(cleanup, "returns cleanup callback");
  assert.equal(appended.length, 1);
  assert.equal(trackEl.kind, "subtitles");
  assert.equal(trackEl.label, "English (Local)");
  assert.equal(trackEl.default, true);
  assert.equal(trackEl.src, "blob:zenkai-pip-1");
  assert.equal(trackEl.track?.mode, "showing");
  assert.equal(createdBlobs.length, 1);

  const serializedText = await createdBlobs[0].text();
  assert.ok(serializedText.startsWith("WEBVTT"));
  assert.ok(serializedText.includes("00:00:03.500 --> 00:00:06.500"), serializedText);
  assert.ok(serializedText.includes("<i>Hello from local upload</i>"), serializedText);

  // Cleanup disables track, removes node, and revokes Blob URL once
  cleanup();
  assert.equal(trackEl.track?.mode, "disabled");
  assert.equal(removed, true);
  assert.deepEqual(revokedUrls, ["blob:zenkai-pip-1"]);

  // Idempotent second cleanup call
  cleanup();
  assert.deepEqual(revokedUrls, ["blob:zenkai-pip-1"]);

  // Empty cues returns null and creates no Blob
  assert.equal(mountPipSubtitleTrack(host, [], 0, "Empty"), null);
});

test("Android PiP bridge detects window flag, document class/attribute, and syncs state cleanly", () => {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const win: AndroidPipBridgeWindow = {};
  const doc: AndroidPipDocumentLike = {
    documentElement: {
      classList: {
        contains: (cls) => classes.has(cls),
        toggle: (cls, force) => {
          const next = force ?? !classes.has(cls);
          if (next) classes.add(cls);
          else classes.delete(cls);
          return next;
        },
      },
      getAttribute: (name) => attrs.get(name) ?? null,
      setAttribute: (name, value) => {
        attrs.set(name, value);
      },
      removeAttribute: (name) => {
        attrs.delete(name);
      },
    },
  };

  assert.equal(isAndroidPipActive(win, doc), false);

  applyAndroidPipDocumentState(true, win, doc);
  assert.equal(win.__ZENKAI_PIP__, true);
  assert.equal(classes.has(ANDROID_PIP_ROOT_CLASS), true);
  assert.equal(attrs.get(ANDROID_PIP_DATA_ATTR), "true");
  assert.equal(isAndroidPipActive(win, doc), true);

  applyAndroidPipDocumentState(false, win, doc);
  assert.equal(win.__ZENKAI_PIP__, false);
  assert.equal(classes.has(ANDROID_PIP_ROOT_CLASS), false);
  assert.equal(attrs.has(ANDROID_PIP_DATA_ATTR), false);
  assert.equal(isAndroidPipActive(win, doc), false);

  // Also detects document class even when window flag is unset
  classes.add(ANDROID_PIP_ROOT_CLASS);
  assert.equal(isAndroidPipActive({}, doc), true);
});

test("subscribeAndroidPipMode reacts to zenkai:pip-mode events and unsubscribes cleanly", () => {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const classes = new Set<string>();
  const attrs = new Map<string, string>();

  const mockWindow = {
    __ZENKAI_PIP__: false,
    addEventListener: (type: string, fn: (event: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: Event) => {
      for (const fn of listeners.get(event.type) ?? []) {
        fn(event);
      }
      return true;
    },
  };

  const mockDocument = {
    documentElement: {
      classList: {
        contains: (cls: string) => classes.has(cls),
        toggle: (cls: string, force?: boolean) => {
          const next = force ?? !classes.has(cls);
          if (next) classes.add(cls);
          else classes.delete(cls);
          return next;
        },
      },
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => attrs.set(name, value),
      removeAttribute: (name: string) => attrs.delete(name),
    },
  };

  (globalThis as unknown as { window: unknown }).window = mockWindow;
  (globalThis as unknown as { document: unknown }).document = mockDocument;

  try {
    const observed: boolean[] = [];
    const unsub = subscribeAndroidPipMode((active) => observed.push(active));

    mockWindow.dispatchEvent(
      new CustomEvent(ANDROID_PIP_MODE_EVENT, { detail: { active: true } })
    );
    assert.deepEqual(observed, [true]);
    assert.equal(mockWindow.__ZENKAI_PIP__, true);
    assert.equal(classes.has(ANDROID_PIP_ROOT_CLASS), true);
    assert.equal(attrs.get(ANDROID_PIP_DATA_ATTR), "true");

    mockWindow.dispatchEvent(
      new CustomEvent(ANDROID_PIP_MODE_EVENT, { detail: { active: false } })
    );
    assert.deepEqual(observed, [true, false]);
    assert.equal(mockWindow.__ZENKAI_PIP__, false);
    assert.equal(classes.has(ANDROID_PIP_ROOT_CLASS), false);
    assert.equal(attrs.has(ANDROID_PIP_DATA_ATTR), false);

    unsub();
    mockWindow.dispatchEvent(
      new CustomEvent(ANDROID_PIP_MODE_EVENT, { detail: { active: true } })
    );
    assert.deepEqual(observed, [true, false]);
  } finally {
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
});

test("isAndroidPipEligibleRoute and resolveCurrentRoutePathname strictly gate Watch/Play routes", () => {
  assert.equal(isAndroidPipEligibleRoute("/watch/show-1/1"), true);
  assert.equal(isAndroidPipEligibleRoute("/play/clip-42"), true);
  assert.equal(isAndroidPipEligibleRoute("/"), false);
  assert.equal(isAndroidPipEligibleRoute("/browse"), false);
  assert.equal(isAndroidPipEligibleRoute("/anime/show-1"), false);
  assert.equal(isAndroidPipEligibleRoute("/schedule"), false);
  assert.equal(isAndroidPipEligibleRoute("/settings"), false);

  assert.equal(
    resolveCurrentRoutePathname({ location: { hash: "#/watch/abc/3?t=12", pathname: "/" } }),
    "/watch/abc/3"
  );
  assert.equal(
    resolveCurrentRoutePathname({ location: { hash: "#/browse?sort=top", pathname: "/" } }),
    "/browse"
  );
  assert.equal(
    resolveCurrentRoutePathname({ location: { hash: "#/anime/abc", pathname: "/" } }),
    "/anime/abc"
  );
  assert.equal(
    resolveCurrentRoutePathname({ location: { hash: "", pathname: "/watch/abc/1" } }),
    "/watch/abc/1"
  );
});

test("syncAndroidPipState suppresses playing=true on non-Watch routes and sends watchRoute flag", () => {
  const sent: Array<Record<string, unknown>> = [];
  const makeWin = (hash: string): AndroidPipBridgeWindow => ({
    location: { hash, pathname: "/" },
    ZenkaiNativeBridge: {
      postMessage: (raw: string) => {
        sent.push(JSON.parse(raw) as Record<string, unknown>);
      },
    },
  });

  // On Browse or Anime Detail, even a stale playing=true call is forced to playing=false, watchRoute=false
  syncAndroidPipState(true, true, makeWin("#/browse"));
  syncAndroidPipState(true, true, makeWin("#/anime/show-1"));
  assert.deepEqual(sent, [
    { type: "updateState", playing: false, hasSkipIntro: false, watchRoute: false },
    { type: "updateState", playing: false, hasSkipIntro: false, watchRoute: false },
  ]);

  // On Watch page, playing=true enables Android PiP and pause/unmount clears it
  sent.length = 0;
  const watchWin = makeWin("#/watch/show-1/2");
  syncAndroidPipState(true, true, watchWin);
  syncAndroidPipState(false, true, watchWin);
  assert.deepEqual(sent, [
    { type: "updateState", playing: true, hasSkipIntro: true, watchRoute: true },
    { type: "updateState", playing: false, hasSkipIntro: false, watchRoute: true },
  ]);
});


