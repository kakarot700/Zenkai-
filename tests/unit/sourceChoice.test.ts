import test from "node:test";
import assert from "node:assert/strict";
import { MAX_AUTO_FAILURES, autoFailureAllowed, chooseSource } from "../../src/lib/sourceChoice";

const base = { ranked: ["a", "b", "c"], failed: [] as string[], pinned: null, latched: null };

test("before any decision, the best ranked source is taken and latched", () => {
  const choice = chooseSource(base);
  assert.equal(choice.activeId, "a");
  assert.equal(choice.latch, "a");
});

test("a later probe result cannot move a picture that is already loading", () => {
  // Latency answers arrive after the frame started; re-ranking then used to
  // make the player flick through servers mid-load.
  const choice = chooseSource({
    ranked: ["b", "a", "c"],
    failed: [],
    pinned: null,
    latched: "a",
  });
  assert.equal(choice.activeId, "a", "the latched source stays");
  assert.equal(choice.latch, "a");
});

test("only a failure moves it, and then to the next untried source", () => {
  const choice = chooseSource({ ...base, failed: ["a"], latched: "a" });
  assert.equal(choice.activeId, "b");
  assert.equal(choice.latch, "b");
});

test("a source the person picked beats both the ranking and the latch", () => {
  const choice = chooseSource({ ...base, pinned: "c", latched: "a" });
  assert.equal(choice.activeId, "c");
});

test("an episode with nowhere left to go says so instead of looping", () => {
  const choice = chooseSource({ ...base, failed: ["a", "b", "c"], latched: "c" });
  assert.equal(choice.activeId, null);
  assert.equal(choice.latch, null);
});

test("an unranked or invalid latched id (such as 'auto') is ignored in favor of the top ranked server", () => {
  const autoLatched = chooseSource({
    ranked: ["b", "c"],
    failed: [],
    pinned: null,
    latched: "auto",
  });
  assert.equal(autoLatched.activeId, "b");
  assert.equal(autoLatched.latch, "b");

  const staleLatched = chooseSource({
    ranked: ["b", "c"],
    failed: ["b"],
    pinned: null,
    latched: "removed-server",
  });
  assert.equal(staleLatched.activeId, "c");
  assert.equal(staleLatched.latch, "c");
});

test("automatic moves are capped; the last one has to be the viewer's", () => {
  assert.ok(MAX_AUTO_FAILURES > 2, "budget explores independent engine families beyond 2 failures");
  assert.equal(autoFailureAllowed(0), true);
  assert.equal(autoFailureAllowed(2), true);
  assert.equal(autoFailureAllowed(MAX_AUTO_FAILURES - 1), true);
  assert.equal(autoFailureAllowed(MAX_AUTO_FAILURES), false);
  assert.equal(autoFailureAllowed(MAX_AUTO_FAILURES + 5), false);
});
