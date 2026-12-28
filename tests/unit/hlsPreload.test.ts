import test from "node:test";
import assert from "node:assert/strict";
import {
  preloadHlsEngine,
  __resetHlsPreloadForTests,
} from "../../src/lib/hlsPreload";

test("preloadHlsEngine retries after a rejected import and caches the Promise after success", async () => {
  type HlsModule = typeof import("hls.js");
  const fakeModule = { default: class FakeHls {} } as unknown as HlsModule;
  let attempts = 0;

  __resetHlsPreloadForTests(() => {
    attempts += 1;
    if (attempts === 1) {
      return Promise.reject(new Error("transient chunk load error"));
    }
    return Promise.resolve(fakeModule);
  });

  try {
    // Concurrent callers during the failing load share the same in-flight Promise
    const firstA = preloadHlsEngine();
    const firstB = preloadHlsEngine();
    assert.equal(firstA, firstB, "concurrent callers share in-flight Promise");
    assert.equal(attempts, 1);

    await assert.rejects(firstA, /transient chunk load error/);
    await assert.rejects(firstB, /transient chunk load error/);

    // Subsequent call retries cleanly now that the rejected Promise was cleared
    const secondA = preloadHlsEngine();
    const secondB = preloadHlsEngine();
    assert.equal(secondA, secondB, "concurrent callers share retry Promise");
    assert.equal(attempts, 2);
    assert.equal(await secondA, fakeModule);

    // Resolved module remains cached for future callers
    const third = preloadHlsEngine();
    assert.equal(third, secondA, "resolved Promise stays cached");
    assert.equal(attempts, 2);
    assert.equal(await third, fakeModule);
  } finally {
    __resetHlsPreloadForTests();
  }
});
