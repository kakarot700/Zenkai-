import test from "node:test";
import assert from "node:assert/strict";
import { normalizeListenerRegistration } from "../../src/lib/capacitorListener";

test("normalizes a synchronous Capacitor listener handle", async () => {
  const handle = { remove: async () => undefined };
  assert.equal(await normalizeListenerRegistration(handle), handle);
});

test("preserves an asynchronous Capacitor listener handle", async () => {
  const handle = { remove: async () => undefined };
  assert.equal(await normalizeListenerRegistration(Promise.resolve(handle)), handle);
});
