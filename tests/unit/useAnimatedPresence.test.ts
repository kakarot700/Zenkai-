import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useAnimatedPresence } from "../../src/hooks/useAnimatedPresence";

function Probe({ open, exitDurationMs = 200 }: { open: boolean; exitDurationMs?: number }) {
  const state = useAnimatedPresence(open, exitDurationMs);
  return createElement("div", {
    "data-mounted": String(state.mounted),
    "data-stage": state.stage,
    "data-closing": String(state.closing),
  });
}

test("useAnimatedPresence renders initial open and closed states cleanly in SSR", () => {
  const closedMarkup = renderToStaticMarkup(createElement(Probe, { open: false }));
  assert.ok(closedMarkup.includes('data-mounted="false"'));
  assert.ok(closedMarkup.includes('data-stage="exit"'));
  assert.ok(closedMarkup.includes('data-closing="false"'));

  const openMarkup = renderToStaticMarkup(createElement(Probe, { open: true }));
  assert.ok(openMarkup.includes('data-mounted="true"'));
  assert.ok(openMarkup.includes('data-stage="entered"'));
  assert.ok(openMarkup.includes('data-closing="false"'));
});
