import test from "node:test";
import assert from "node:assert/strict";
import { subscribeScroll, refreshScrollMetrics, type ScrollSnapshot } from "../../src/lib/scrollHub";

test("scrollHub batches scroll events into a single rAF callback, caches metrics, and cleans up on last unsubscribe", (t) => {
  const originalWindow = (globalThis as Record<string, unknown>).window;
  const originalDocument = (globalThis as Record<string, unknown>).document;
  const originalResizeObserver = (globalThis as Record<string, unknown>).ResizeObserver;

  t.after(() => {
    if (originalWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = originalDocument;
    if (originalResizeObserver === undefined) delete (globalThis as Record<string, unknown>).ResizeObserver;
    else (globalThis as Record<string, unknown>).ResizeObserver = originalResizeObserver;
  });

  const listeners = new Map<string, Set<() => void>>();
  let rafQueue: Array<() => void> = [];
  let scrollY = 0;
  let scrollHeight = 2000;
  const clientHeight = 800;
  let scrollHeightReads = 0;
  let roDisconnected = false;

  (globalThis as Record<string, unknown>).ResizeObserver = class MockRO {
    observe() {}
    disconnect() {
      roDisconnected = true;
    }
  };

  (globalThis as Record<string, unknown>).document = {
    documentElement: {
      get scrollHeight() {
        scrollHeightReads += 1;
        return scrollHeight;
      },
      get clientHeight() {
        return clientHeight;
      },
      get scrollTop() {
        return scrollY;
      },
    },
    body: {},
  };

  (globalThis as Record<string, unknown>).window = {
    get scrollY() {
      return scrollY;
    },
    innerHeight: clientHeight,
    addEventListener(type: string, cb: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      listeners.get(type)?.delete(cb);
    },
    requestAnimationFrame(cb: () => void) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame() {
      rafQueue = [];
    },
  };

  const receivedA: ScrollSnapshot[] = [];
  const receivedB: ScrollSnapshot[] = [];

  const unsubA = subscribeScroll((snap) => receivedA.push(snap));
  const unsubB = subscribeScroll((snap) => receivedB.push(snap));

  // Only one passive scroll listener attached for multiple subscribers
  assert.equal(listeners.get("scroll")?.size, 1);
  assert.equal(receivedA.length, 1);
  assert.equal(receivedB.length, 1);
  assert.equal(receivedA[0].maxScroll, 1200);
  const readsAfterMount = scrollHeightReads;

  // Fire 5 scroll events before rAF flushes — should batch into 1 rAF with 0 scrollHeight reads
  scrollY = 600;
  for (let i = 0; i < 5; i += 1) {
    listeners.get("scroll")?.forEach((cb) => cb());
  }
  assert.equal(rafQueue.length, 1);
  const flush = rafQueue.shift()!;
  flush();

  assert.equal(scrollHeightReads, readsAfterMount, "scroll must not read scrollHeight");
  assert.equal(receivedA.length, 2);
  assert.equal(receivedB.length, 2);
  assert.equal(receivedA[1].scrollY, 600);
  assert.equal(receivedA[1].progress, 0.5);

  // Refreshing metrics updates maxScroll
  scrollHeight = 2800;
  refreshScrollMetrics();
  rafQueue.shift()?.();
  assert.equal(receivedA[2].maxScroll, 2000);
  assert.equal(receivedA[2].progress, 0.3);

  // Unsubscribing first listener keeps hub active; unsubscribing last cleans up
  unsubA();
  assert.equal(listeners.get("scroll")?.size, 1);
  unsubB();
  assert.equal(listeners.get("scroll")?.size, 0);
  assert.equal(roDisconnected, true);
});
