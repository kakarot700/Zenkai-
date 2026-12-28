import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync(new URL("../../src/pages/WatchAnime.tsx", import.meta.url), "utf8");

const css = readFileSync(new URL("../../src/liquid-glass.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  ""
);

/** Every selector in the stylesheet that opens a block, with the at-rules it
    sits inside. Enough to prove which layer a rule ended up in. */
function rules(source: string): { selector: string; atRules: string[] }[] {
  const found: { selector: string; atRules: string[] }[] = [];
  const stack: string[] = [];
  let buffer = "";
  for (const character of source) {
    if (character === "{") {
      const head = buffer.trim();
      if (head.startsWith("@")) {
        stack.push(head);
      } else {
        if (head) found.push({ selector: head.replace(/\s+/g, " "), atRules: [...stack] });
        stack.push("");
      }
      buffer = "";
    } else if (character === "}") {
      stack.pop();
      buffer = "";
    } else {
      buffer += character;
    }
  }
  return found;
}

const all = rules(css);
const selectors = new Set(all.map((rule) => rule.selector));

test("the landscape view has rules that can beat the utility classes", () => {
  const rule = all.find((entry) => entry.selector === ".watch-player.watch-player--landscape");
  assert.ok(rule, "the rotated player is styled at all");
  // Tailwind's utilities sit in @layer utilities; a rule in @layer components
  // loses to them, which silently undoes aspect-video, rounded-* and relative.
  assert.deepEqual(rule.atRules, [], "it is unlayered, so it wins");
});

test("the scanner can tell a layered rule from an unlayered one", () => {
  // Proof the assertion above discriminates: the player's own rules are
  // inside the components layer, where utilities would outrank them.
  const layered = all.find((entry) => entry.selector === ".watch-view-trigger");
  assert.ok(layered);
  assert.deepEqual(layered.atRules, ["@layer components"]);
});

test("the rest of the landscape contract is present", () => {
  assert.ok(selectors.has(".watch-exit"), "there is a way out that sits above the picture");
  assert.ok(
    selectors.has(".watch-player--landscape .watch-player__exit"),
    "the in-screen exit is hidden inside the turned box"
  );
  assert.ok(selectors.has('body[data-view="landscape"]'), "the page behind stops scrolling");
});

test("the landscape control lives beside the transport, not over the picture", () => {
  const transport = page.indexOf("const transport = (");
  const control = page.indexOf("watch-view-trigger");
  const markup = page.indexOf('className="watch-page');
  assert.ok(transport > 0 && markup > transport, "the page still has both halves");
  assert.ok(
    control > transport && control < markup,
    "the trigger is in the transport row, which is below the screen"
  );
  // The only thing allowed over a playing picture is the way out of full screen.
  assert.ok(selectors.has(".watch-player__exit"));
  assert.equal(page.includes("watch-player__expand"), false, "the old overlay control is gone");
});

test("the full screen escape keeps its safe area and sits above the stage overlay", () => {
  const rule = css.slice(css.indexOf(".watch-player__exit {"));
  const block = rule.slice(0, rule.indexOf("}"));
  assert.match(block, /env\(safe-area-inset-top/, "clear of a notch");
  assert.match(block, /env\(safe-area-inset-right/, "and of the rounded edge");
  const zMatch = block.match(/z-index:\s*(\d+)/);
  assert.ok(zMatch, "has an explicit z-index");
  const z = Number(zMatch[1]);
  assert.ok(z > 15 && z < 40, `z-index (${z}) sits above z-[15] stage overlay and below z-40 menus`);
  assert.ok(selectors.has(".watch-view-trigger__name"), "it reads as a word once there is room");
});

test("rotate(90deg) is guarded by @media (orientation: portrait) and native :fullscreen resets are unlayered", () => {
  const portraitRule = all.find(
    (entry) =>
      entry.selector === ".watch-player.watch-player--landscape" &&
      entry.atRules.includes("@media (orientation: portrait)")
  );
  assert.ok(portraitRule, "portrait orientation media query guards rotated fallback");
  assert.deepEqual(
    portraitRule.atRules,
    ["@media (orientation: portrait)"],
    "portrait media query remains unlayered"
  );

  for (const pseudo of [".watch-player:fullscreen", ".watch-player:-webkit-full-screen"]) {
    const fsRule = all.find((entry) => entry.selector === pseudo);
    assert.ok(fsRule, `${pseudo} rule exists`);
    assert.deepEqual(fsRule.atRules, [], `${pseudo} is unlayered so it beats Tailwind utilities`);
    const slice = css.slice(css.indexOf(`${pseudo} {`));
    const block = slice.slice(0, slice.indexOf("}"));
    assert.match(block, /border-radius:\s*0/, `${pseudo} clears border radius`);
    assert.match(block, /aspect-ratio:\s*auto/, `${pseudo} clears aspect ratio`);
    assert.match(block, /max-height:\s*none/, `${pseudo} clears height caps`);
  }
});
