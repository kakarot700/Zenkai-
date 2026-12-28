import test from "node:test";
import assert from "node:assert/strict";
import {
  canGoFullscreen,
  exitFullscreen,
  exitVideoFullscreen,
  fullscreenElement,
  isRotatedLandscapeElement,
  isVideoFullscreen,
  lockLandscape,
  prefersLandscape,
  requestFullscreen,
  requestVideoFullscreen,
  unlockOrientation,
  visualHorizontalRatio,
  visualPointerDelta,
  visualRectHeight,
} from "../../src/lib/landscape";

/** Runs `body` with document/window replaced, then puts both back. */
function withGlobals(
  t: { after: (fn: () => void) => void },
  values: { document?: unknown; window?: unknown },
  body: () => void | Promise<void>
) {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  t.after(() => {
    for (const [key, saved] of [
      ["document", savedDocument],
      ["window", savedWindow],
    ] as const) {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });
  return body();
}

test("an element that can go full screen is asked, and says yes", async (t) => {
  let asked = 0;
  await withGlobals(t, {}, async () => {
    const ok = await requestFullscreen({ requestFullscreen: () => void (asked += 1) });
    assert.equal(ok, true);
    assert.equal(asked, 1);
  });
});

test("the prefixed API is used when it is the only one there and succeeds", async (t) => {
  let asked = 0;
  const doc: { webkitFullscreenElement: unknown } = { webkitFullscreenElement: null };
  await withGlobals(t, { document: doc }, async () => {
    const el = {
      webkitRequestFullscreen: () => {
        asked += 1;
        doc.webkitFullscreenElement = el;
      },
    };
    const ok = await requestFullscreen(el);
    assert.equal(ok, true, "prefixed fullscreen succeeds when fullscreenElement is set");
    assert.equal(asked, 1);
  });
});

test("prefixed webkitRequestFullscreen returning void with null fullscreenElement returns false", async (t) => {
  let asked = 0;
  await withGlobals(t, { document: { webkitFullscreenElement: null } }, async () => {
    const ok = await requestFullscreen({ webkitRequestFullscreen: () => void (asked += 1) });
    assert.equal(ok, false, "silent webkit refusal must report false");
    assert.equal(asked, 1);
  });
});

test("iOS video fullscreen helpers enter, report, and exit safely", () => {
  let entered = 0;
  let exited = 0;
  const video = {
    webkitSupportsFullscreen: true,
    webkitDisplayingFullscreen: false,
    webkitEnterFullscreen: () => {
      entered += 1;
      video.webkitDisplayingFullscreen = true;
    },
    webkitExitFullscreen: () => {
      exited += 1;
      video.webkitDisplayingFullscreen = false;
    },
  };

  assert.equal(isVideoFullscreen(video), false);
  assert.equal(requestVideoFullscreen(video), true);
  assert.equal(entered, 1);
  assert.equal(isVideoFullscreen(video), true);

  exitVideoFullscreen(video);
  assert.equal(exited, 1);
  assert.equal(isVideoFullscreen(video), false);

  assert.equal(requestVideoFullscreen(null), false);
  assert.equal(requestVideoFullscreen({ webkitSupportsFullscreen: false, webkitEnterFullscreen: () => undefined }), false);
  assert.equal(
    requestVideoFullscreen({
      webkitEnterFullscreen: () => {
        throw new Error("not allowed");
      },
    }),
    false
  );
});

test("a browser with no fullscreen at all says so instead of doing nothing", async (t) => {
  await withGlobals(t, {}, async () => {
    assert.equal(await requestFullscreen({}), false);
    assert.equal(await requestFullscreen(null), false);
    assert.equal(canGoFullscreen({}), false);
    assert.equal(canGoFullscreen({ webkitRequestFullscreen: () => undefined }), true);
  });
});

test("a refusal is an answer, not a crash — iOS Safari and in-app browsers", async (t) => {
  await withGlobals(t, {}, async () => {
    const rejects = await requestFullscreen({
      requestFullscreen: () => Promise.reject(new Error("not allowed")),
    });
    assert.equal(rejects, false, "the caller rotates the screen instead");

    const throws = await requestFullscreen({
      requestFullscreen: () => {
        throw new Error("TypeError: not a function");
      },
    });
    assert.equal(throws, false);
  });
});

test("the phone is only turned sideways when the browser allows it", async (t) => {
  await withGlobals(t, {}, async () => {
    let locked: string | null = null;
    Object.defineProperty(globalThis, "window", {
      value: {
        screen: {
          orientation: {
            lock: (orientation: string) => {
              locked = orientation;
              return Promise.resolve();
            },
            unlock: () => undefined,
          },
        },
      },
      configurable: true,
    });
    assert.equal(await lockLandscape(), true);
    assert.equal(locked, "landscape");
  });
});

test("a refused orientation lock is not an error either", async (t) => {
  await withGlobals(t, {}, async () => {
    Object.defineProperty(globalThis, "window", {
      value: { screen: { orientation: { lock: () => Promise.reject(new Error("no")) } } },
      configurable: true,
    });
    assert.equal(await lockLandscape(), false);
    unlockOrientation(); // nothing to unlock, and no throw
  });
});

test("a browser without an orientation API is not asked twice", async (t) => {
  await withGlobals(t, { window: { screen: {} } }, async () => {
    assert.equal(await lockLandscape(), false);
    unlockOrientation();
  });
});

test("leaving full screen uses whichever exit the browser has", async (t) => {
  let exits = 0;
  await withGlobals(t, { document: { exitFullscreen: () => void (exits += 1) } }, async () => {
    await exitFullscreen();
    assert.equal(exits, 1);
  });

  let prefixed = 0;
  await withGlobals(t, { document: { webkitExitFullscreen: () => void (prefixed += 1) } }, async () => {
    await exitFullscreen();
    assert.equal(prefixed, 1, "the prefixed exit is the fallback");
  });
});

test("an exit that throws is not worth a broken promise", async (t) => {
  await withGlobals(
    t,
    {
      document: {
        exitFullscreen: () => {
          throw new Error("already out");
        },
      },
    },
    async () => {
      await exitFullscreen();
    }
  );
});

test("the full screen element is found under either name", async (t) => {
  const element = { tag: "div" };
  await withGlobals(t, { document: { fullscreenElement: element } }, () => {
    assert.equal(fullscreenElement(), element);
  });

  const legacy = { tag: "section" };
  await withGlobals(t, { document: { webkitFullscreenElement: legacy } }, () => {
    assert.equal(fullscreenElement(), legacy);
  });

  await withGlobals(t, { document: {} }, () => {
    assert.equal(fullscreenElement(), null);
  });
});

test("landscape is offered to fingers, not to mice", async (t) => {
  await withGlobals(
    t,
    { window: { matchMedia: () => ({ matches: true }) } },
    () => {
      assert.equal(prefersLandscape(), true);
    }
  );

  await withGlobals(
    t,
    { window: { matchMedia: () => ({ matches: false }) } },
    () => {
      assert.equal(prefersLandscape(), false);
    }
  );

  await withGlobals(
    t,
    {
      window: {
        matchMedia: () => {
          throw new Error("no matchMedia");
        },
      },
    },
    () => {
      assert.equal(prefersLandscape(), false, "an old browser keeps the plain button");
    }
  );
});

test("rotated 90deg pointer helpers map visual horizontal ratio and vertical lift/swipes", () => {
  // Simulated 390x844 portrait viewport with rotated timeline along left edge
  const timelineRect = { left: 16, top: 20, width: 24, height: 800 };
  const startY = timelineRect.top + 0.1 * timelineRect.height;
  const endY = timelineRect.top + 0.9 * timelineRect.height;

  assert.ok(Math.abs(visualHorizontalRatio(28, startY, timelineRect, true) - 0.1) < 1e-6);
  assert.ok(Math.abs(visualHorizontalRatio(28, endY, timelineRect, true) - 0.9) < 1e-6);

  // Dragging along visual timeline does not produce spurious vertical lift
  const alongTimeline = visualPointerDelta(28, startY, 28, endY, true);
  assert.equal(alongTimeline.dy, 0);
  assert.equal(alongTimeline.dx, endY - startY);

  // Lifting finger visually up (toward right edge of portrait phone) increases dy
  const liftUp = visualPointerDelta(28, startY, 108, startY, true);
  assert.equal(liftUp.dy, 80);
  assert.equal(liftUp.dx, 0);

  // Visual stage rect in 390x844 rotated portrait
  const stageRect = { left: 0, top: 0, width: 390, height: 844 };
  assert.equal(visualRectHeight(stageRect, true), 390);
  assert.ok(visualHorizontalRatio(200, 760, stageRect, true) > 0.7, "visual right edge maps > 0.7");
  assert.ok(visualHorizontalRatio(200, 80, stageRect, true) < 0.3, "visual left edge maps < 0.3");

  // Unrotated math stays untouched
  assert.ok(Math.abs(visualHorizontalRatio(100, 50, { left: 0, top: 0, width: 400, height: 20 }, false) - 0.25) < 1e-6);
  assert.deepEqual(visualPointerDelta(50, 200, 80, 120, false), { dx: 30, dy: 80 });
  assert.equal(visualRectHeight(stageRect, false), 844);
});

test("isRotatedLandscapeElement is true only inside .watch-player--landscape in portrait", async (t) => {
  const insideLandscape = { closest: (sel: string) => (sel === ".watch-player--landscape" ? {} : null) } as unknown as Element;
  const outsideLandscape = { closest: () => null } as unknown as Element;

  await withGlobals(
    t,
    { window: { matchMedia: (q: string) => ({ matches: q === "(orientation: portrait)" }) } },
    () => {
      assert.equal(isRotatedLandscapeElement(insideLandscape), true);
      assert.equal(isRotatedLandscapeElement(outsideLandscape), false);
    }
  );

  await withGlobals(
    t,
    { window: { matchMedia: () => ({ matches: false }) } },
    () => {
      assert.equal(isRotatedLandscapeElement(insideLandscape), false, "landscape viewport disables 90deg mapping");
    }
  );
});
