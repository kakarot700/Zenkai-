import test from "node:test";
import assert from "node:assert/strict";
import { auditClientSource } from "../../scripts/compat-audit.mjs";
import "../../src/lib/polyfills";

test("Chrome 64+ polyfills expose required globals and prototypes", async () => {
  assert.ok(globalThis);
  assert.deepEqual([1, [2, [3]]].flat(2), [1, 2, 3]);
  assert.deepEqual(
    [1, 2].flatMap((n) => [n, n * 10]),
    [1, 10, 2, 20]
  );
  assert.deepEqual(
    Object.fromEntries([
      ["a", 1],
      ["b", 2],
    ]),
    { a: 1, b: 2 }
  );

  const settled = await Promise.allSettled([
    Promise.resolve("ok"),
    Promise.reject(new Error("fail")),
  ]);
  assert.deepEqual(settled[0], { status: "fulfilled", value: "ok" });
  assert.equal(settled[1].status, "rejected");

  const matches = Array.from("a1b2".matchAll(/[a-z](\d)/g)).map((m) => m[1]);
  assert.deepEqual(matches, ["1", "2"]);
  assert.equal("foo-bar-foo".replaceAll("foo", "baz"), "baz-bar-baz");

  const microtaskRan = await new Promise<boolean>((resolve) => {
    queueMicrotask(() => resolve(true));
  });
  assert.equal(microtaskRan, true);

  const uuid = crypto.randomUUID();
  assert.match(
    uuid,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
});

test("compat-audit flags unpolyfilled ES2019-ES2024 APIs in client source", () => {
  const bad = [
    "const a = arr.at(0);",
    "const b = Object.hasOwn(obj, 'x');",
    "const c = arr.findLast(Boolean);",
    "const d = arr.findLastIndex(Boolean);",
    "const e = arr.toSorted();",
    "const f = arr.toReversed();",
    "const g = arr.toSpliced(0, 1);",
    "const h = Promise.any([p1, p2]);",
    "const i = structuredClone(obj);",
  ].join("\n");

  const diags: string[] = auditClientSource(bad, "src/lib/example.ts");
  assert.equal(diags.length, 9);
  assert.ok(diags.some((d) => d.includes(".at()")));
  assert.ok(diags.some((d) => d.includes("Object.hasOwn()")));
  assert.ok(diags.some((d) => d.includes("findLast()")));
  assert.ok(diags.some((d) => d.includes("findLastIndex()")));
  assert.ok(diags.some((d) => d.includes("toSorted()")));
  assert.ok(diags.some((d) => d.includes("toReversed()")));
  assert.ok(diags.some((d) => d.includes("toSpliced()")));
  assert.ok(diags.some((d) => d.includes("Promise.any()")));
  assert.ok(diags.some((d) => d.includes("structuredClone()")));
});

test("compat-audit allows polyfilled APIs and skips src/lib/polyfills.ts", () => {
  const good = [
    "const a = [1, [2]].flat();",
    "const b = Object.fromEntries([['k', 1]]);",
    "const c = Promise.allSettled([]);",
    "const d = 'a-b'.replaceAll('-', '_');",
    "const e = crypto.randomUUID();",
  ].join("\n");
  assert.deepEqual(auditClientSource(good, "src/lib/ok.ts"), []);
  assert.deepEqual(auditClientSource("Object.hasOwn({}, 'a');", "src/lib/polyfills.ts"), []);
});
