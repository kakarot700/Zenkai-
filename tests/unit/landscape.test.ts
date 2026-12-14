import test from "node:test";
import assert from "node:assert/strict";
import {
  canGoFullscreen,
  exitFullscreen,
  fullscreenElement,
  lockLandscape,
  prefersLandscape,
  requestFullscreen,
  unlockOrientation,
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

test("the prefixed API is used when it is the only one there", async (t) => {
  let asked = 0;
  await withGlobals(t, {}, async () => {
    const ok = await requestFullscreen({ webkitRequestFullscreen: () => void (asked += 1) });
    assert.equal(ok, true, "iOS-era Safari still counts");
    assert.equal(asked, 1);
  });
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
