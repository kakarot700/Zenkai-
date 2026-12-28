import test from "node:test";
import assert from "node:assert/strict";
import {
  CROSS_ORIGIN_MESSAGE,
  canSaveDirectly,
  downloadName,
  hostLabel,
  saveBlob,
  saveBlobAsync,
  saveUrl,
  saveWithGesture,
} from "../../src/lib/download";

test("filenames survive every file manager", () => {
  assert.equal(
    downloadName("Attack on Titan", { ep: 3, lang: "sub", url: "https://h/a.mp4" }),
    "Zenkai - Attack on Titan - E03 (SUB).mp4"
  );
  // Reserved characters, runs of space, trailing dots and a padded episode.
  assert.equal(
    downloadName('  Fate/Zero: "Kings"  ', { ep: 12, url: "https://h/a.webm" }),
    "Zenkai - Fate Zero Kings - E12.webm"
  );
  assert.equal(downloadName("Trailing dots...", {}), "Zenkai - Trailing dots.mp4");
  // Long titles are bounded; the extension still lands at the end.
  const long = downloadName("x".repeat(200), { ep: 1, ext: "mkv" });
  assert.ok(long.length <= 100, long);
  assert.ok(long.endsWith(".mkv"), long);
  // Nothing usable left over still yields a legal name.
  assert.equal(downloadName("///", {}), "Zenkai - Episode.mp4");
  assert.equal(downloadName("", { ep: 0 }), "Zenkai - Episode - E00.mp4");
});

test("a host name is what the viewer recognises", () => {
  assert.equal(hostLabel("https://www.megaplay.buzz/stream/mal/1/2/sub"), "megaplay.buzz");
  assert.equal(hostLabel("not a url"), "not a url");
});

test("only URLs the browser may read are offered as direct saves", () => {
  assert.equal(canSaveDirectly("https://raw.githubusercontent.com/o/r/main/v/a.mp4"), true);
  assert.equal(canSaveDirectly("https://cdn.jsdelivr.net/gh/o/r@1/a.webm"), true);
  assert.equal(canSaveDirectly("https://megaplay.buzz/stream/mal/1/2/sub"), false);
  assert.equal(canSaveDirectly("https://raw.githubusercontent.com.evil.test/a.mp4"), false);
  assert.equal(canSaveDirectly("http://raw.githubusercontent.com/a.mp4"), true);
  assert.equal(canSaveDirectly("javascript:alert(1)"), false);
  assert.equal(canSaveDirectly("data:video/mp4;base64,AA"), false);
  assert.equal(canSaveDirectly(null), false);
  assert.equal(canSaveDirectly(""), false);
  // Same-origin media is readable by definition.
  const previous = (globalThis as any).location;
  (globalThis as any).location = { origin: "https://otaku.test", href: "https://otaku.test/#/" };
  try {
    assert.equal(canSaveDirectly("https://otaku.test/videos/clip.mp4"), true);
    assert.equal(canSaveDirectly("/videos/clip.mp4"), true);
    assert.equal(canSaveDirectly("https://other.test/clip.mp4"), false);
  } finally {
    if (previous === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = previous;
  }
});

test("saving reports progress and hands a named file to the browser", async (t) => {
  const originalFetch = globalThis.fetch;
  const created: { href?: string; download?: string; clicked: boolean }[] = [];
  (URL as any).createObjectURL = () => "blob:fixture";
  (URL as any).revokeObjectURL = () => undefined;
  (globalThis as any).window = { setTimeout: () => 0 };
  (globalThis as any).document = {
    createElement: () => {
      const anchor = { clicked: false, style: {}, rel: "", remove() {} } as any;
      Object.defineProperty(anchor, "click", {
        value: () => {
          anchor.clicked = true;
        },
      });
      created.push(anchor);
      return anchor;
    },
    body: { append: () => undefined },
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    delete (globalThis as any).document;
    delete (globalThis as any).window;
  });

  const bytes = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of bytes) controller.enqueue(chunk);
          controller.close();
        },
      }),
      { headers: { "content-length": "5", "content-type": "video/webm" } }
    )) as unknown as typeof fetch;

  const stages: string[] = [];
  const seen: (number | null)[] = [];
  await saveUrl("https://raw.githubusercontent.com/o/r/main/a.webm", "Otaku - A.webm", (percent, stage) => {
    stages.push(stage);
    seen.push(percent);
  });

  assert.equal(created.length, 1);
  assert.equal(created[0].download, "Otaku - A.webm");
  assert.equal(created[0].clicked, true);
  assert.deepEqual(stages, ["starting", "saving", "saving", "done"]);
  assert.deepEqual(seen, [null, 60, 100, 100]);

  // A host that cannot be read is refused before any request is made.
  let fetched = 0;
  globalThis.fetch = (async () => {
    fetched += 1;
    return new Response("");
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => saveUrl("https://megaplay.buzz/stream/mal/1/2/sub", "x.mp4"),
    new RegExp(CROSS_ORIGIN_MESSAGE.slice(0, 30))
  );
  assert.equal(fetched, 0);

  // A refused download surfaces instead of writing an empty file.
  globalThis.fetch = (async () => new Response("", { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(() => saveUrl("https://cdn.jsdelivr.net/gh/o/r@1/a.mp4", "x.mp4"), /refused/);
  assert.equal(created.length, 1);
});

test("saving from a tap prefers the share sheet, then the download manager", async (t) => {
  const created: { download?: string; clicked: boolean; style: any }[] = [];
  (URL as any).createObjectURL = () => "blob:tap";
  (URL as any).revokeObjectURL = () => undefined;
  (globalThis as any).window = { setTimeout: () => 0 };
  (globalThis as any).document = {
    createElement: () => {
      const anchor = { clicked: false, style: {}, rel: "", remove() {} } as any;
      Object.defineProperty(anchor, "click", { value: () => { anchor.clicked = true; } });
      created.push(anchor);
      return anchor;
    },
    body: { append: () => undefined },
  };

  const shared: string[] = [];
  const navigatorStub: any = {
    canShare: () => true,
    share: async (data: any) => { shared.push(data.files[0].name); },
  };
  Object.defineProperty(globalThis, "navigator", { value: navigatorStub, configurable: true });
  t.after(() => {
    delete (globalThis as any).document;
    delete (globalThis as any).window;
    delete (globalThis as any).navigator;
  });

  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "video/mp2t" });
  assert.deepEqual(await saveWithGesture(blob, "Otaku - A.ts"), { via: "share" });
  assert.deepEqual(shared, ["Otaku - A.ts"]);
  assert.equal(created.length, 0, "the share sheet replaces the synthetic click");

  // No share support (desktop, most WebViews): the download manager is used,
  // from an element that was laid out rather than hidden.
  navigatorStub.canShare = () => false;
  assert.deepEqual(await saveWithGesture(blob, "Otaku - A.ts"), { via: "download" });
  assert.equal(created.length, 1);
  assert.equal(created[0].download, "Otaku - A.ts");
  assert.equal(created[0].clicked, true);
  assert.equal(created[0].style.position, "fixed");

  // Cancelling the share sheet is a decision, not a failure to fall back from.
  navigatorStub.canShare = () => true;
  navigatorStub.share = async () => { throw new DOMException("cancelled", "AbortError"); };
  await assert.rejects(() => saveWithGesture(blob, "Otaku - A.ts"), /cancelled/);
});

test("saveBlobAsync, saveUrl, and saveBlob preserve native permission rejection messages", async (t) => {
  const deniedMessage =
    "Storage permission is required to save files to Downloads on this Android version.";
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        ZenkaiDownloader: {
          beginFile: async () => {
            throw { message: deniedMessage };
          },
          appendChunk: async () => ({ writtenBytes: 0 }),
          finishFile: async () => ({ saved: true, filename: "shot.png" }),
          abortFile: async () => undefined,
        },
      },
    },
  };
  globalThis.fetch = (async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      headers: { "content-type": "video/mp4" },
    })) as unknown as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  });

  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  await assert.rejects(
    () => saveBlobAsync(blob, "shot.png"),
    (err: unknown) => err instanceof Error && err.message === deniedMessage
  );

  await assert.rejects(
    () => saveUrl("https://raw.githubusercontent.com/o/r/main/a.mp4", "ep.mp4"),
    (err: unknown) => err instanceof Error && err.message === deniedMessage
  );

  const reported = await new Promise<Error>((resolve) => {
    saveBlob(blob, "shot.png", resolve);
  });
  assert.equal(reported.message, deniedMessage);
});
