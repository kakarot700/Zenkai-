import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import RelativeAiringLabel from "../../src/components/RelativeAiringLabel";
import useNotifications, { findReminderEntry } from "../../src/lib/notifications";
import {
  computeNextBoundarySec,
  getNextLocalMidnightSec,
} from "../../src/hooks/useBoundaryNowSec";

test("boundary clock helpers schedule only midnight or upcoming slot boundaries", () => {
  const base = Math.floor(new Date(2026, 10, 18, 12, 0, 0).getTime() / 1000);
  const midnight = getNextLocalMidnightSec(base);
  const expectedMidnight = Math.floor(new Date(2026, 10, 19, 0, 0, 0).getTime() / 1000);
  assert.equal(midnight, expectedMidnight);

  // Past and non-finite boundaries are ignored; midnight wins when no earlier slot exists
  assert.equal(computeNextBoundarySec(base, [base - 60, base, Number.NaN, midnight + 3600]), midnight);

  // Earlier upcoming slot boundary wins over midnight
  const slotBoundary = base + 900;
  assert.equal(computeNextBoundarySec(base, [base + 3600, slotBoundary]), slotBoundary);

  // includeMidnight: false returns null when no future slot boundary exists
  assert.equal(computeNextBoundarySec(base, [base - 10], false), null);
  assert.equal(computeNextBoundarySec(base, [slotBoundary], false), slotBoundary);
});

test("RelativeAiringLabel renders formatted countdown, custom render prop, and hideWhenPast", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const soonMarkup = renderToStaticMarkup(
    createElement(RelativeAiringLabel, { airingAt: nowSec + 300 })
  );
  assert.match(soonMarkup, /in [45]m/);

  const customMarkup = renderToStaticMarkup(
    createElement(RelativeAiringLabel, {
      airingAt: nowSec + 300,
      children: (rel) => createElement("span", { "data-state": rel.state }, rel.text),
    })
  );
  assert.ok(customMarkup.includes('data-state="soon"'));

  const hiddenPast = renderToStaticMarkup(
    createElement(RelativeAiringLabel, { airingAt: nowSec - 60, hideWhenPast: true })
  );
  assert.equal(hiddenPast, "");
});

test("per-show reminder selector only changes for the toggled show", () => {
  useNotifications.setState({ reminders: {}, items: [], seenKeys: [] });

  const targetA = { aniListId: 1001, title: "Show A" };
  const targetB = { aniListId: 1002, title: "Show B" };

  let aChanges = 0;
  let bChanges = 0;
  let prevA = Boolean(findReminderEntry(useNotifications.getState().reminders, targetA));
  let prevB = Boolean(findReminderEntry(useNotifications.getState().reminders, targetB));

  const unsub = useNotifications.subscribe((state) => {
    const nextA = Boolean(findReminderEntry(state.reminders, targetA));
    const nextB = Boolean(findReminderEntry(state.reminders, targetB));
    if (!Object.is(prevA, nextA)) {
      prevA = nextA;
      aChanges += 1;
    }
    if (!Object.is(prevB, nextB)) {
      prevB = nextB;
      bChanges += 1;
    }
  });

  try {
    useNotifications.getState().toggleReminder(targetA);
    assert.equal(prevA, true);
    assert.equal(prevB, false);
    assert.equal(aChanges, 1);
    assert.equal(bChanges, 0, "toggling show A must not notify show B selector");

    useNotifications.getState().toggleReminder(targetA);
    assert.equal(prevA, false);
    assert.equal(aChanges, 2);
    assert.equal(bChanges, 0);
  } finally {
    unsub();
    useNotifications.setState({ reminders: {}, items: [], seenKeys: [] });
  }
});

test("rendering 72 AnimeCard instances evaluates window.matchMedia at most once", async () => {
  const prevWindow = (globalThis as any).window;
  let matchMediaCalls = 0;
  (globalThis as any).window = {
    matchMedia: () => {
      matchMediaCalls += 1;
      return { matches: true };
    },
  };

  try {
    const { default: AnimeCard } = await import("../../src/components/AnimeCard");
    const cards = Array.from({ length: 72 }, (_, i) =>
      createElement(AnimeCard, {
        key: `show-${i}`,
        show: {
          _id: `show-${i}`,
          name: `Anime ${i}`,
          thumbnail: null,
          malId: 1000 + i,
          aniListId: 2000 + i,
        },
      })
    );
    const markup = renderToStaticMarkup(createElement(MemoryRouter, null, cards));
    assert.ok(markup.includes("Anime 0") && markup.includes("Anime 71"));
    assert.ok(
      matchMediaCalls <= 1,
      `expected window.matchMedia to be evaluated at most once across 72 cards, got ${matchMediaCalls}`
    );
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  }
});

test("regression guards: no root 30s intervals, no whole-map RemindButton selector, no hover hls preload", () => {
  const home = readFileSync("src/pages/Home.tsx", "utf8");
  const detail = readFileSync("src/pages/AnimeDetail.tsx", "utf8");
  const schedule = readFileSync("src/pages/SchedulePage.tsx", "utf8");
  const remindButton = readFileSync("src/components/RemindButton.tsx", "utf8");
  const animeCard = readFileSync("src/components/AnimeCard.tsx", "utf8");

  // No root 30s intervals in Home, AnimeDetail, or SchedulePage
  assert.doesNotMatch(home, /setInterval\s*\(/, "Home.tsx must not run a root setInterval");
  assert.doesNotMatch(detail, /setInterval\s*\(/, "AnimeDetail.tsx must not run a root setInterval");
  assert.doesNotMatch(schedule, /setInterval\s*\(/, "SchedulePage.tsx must not run a root setInterval");

  // Home delegates hero search to leaf HomeHeroSearch
  assert.ok(home.includes("<HomeHeroSearch"), "Home.tsx must render leaf HomeHeroSearch");
  assert.ok(!home.includes("const [query, setQuery]"), "Home.tsx must not keep hero query state at root");

  // RemindButton uses per-show boolean selector instead of subscribing to full reminders map
  assert.doesNotMatch(
    remindButton,
    /useNotifications\(\s*\(\s*s\s*\)\s*=>\s*s\.reminders\s*\)/,
    "RemindButton must not subscribe to the whole reminders map"
  );
  assert.match(
    remindButton,
    /useNotifications\(\s*\(\s*s\s*\)\s*=>\s*Boolean\(findReminderEntry\(s\.reminders,\s*target\)\)\s*\)/,
    "RemindButton must use a per-show boolean selector with findReminderEntry"
  );

  // AnimeCard caches matchMedia at module scope, skips hover hls preload, keeps quick-play hls preload
  const warmShowMatch = animeCard.match(/const warmShow = \(\) => \{[\s\S]*?const handleQuickPlay/);
  assert.ok(warmShowMatch, "warmShow block should exist in AnimeCard.tsx");
  assert.ok(
    !warmShowMatch[0].includes("preloadHlsEngine"),
    "warmShow must not call preloadHlsEngine() on hover"
  );
  const quickPlayMatch = animeCard.match(/const handleQuickPlay = [\s\S]*?navigate\(/);
  assert.ok(quickPlayMatch, "handleQuickPlay block should exist in AnimeCard.tsx");
  assert.ok(
    quickPlayMatch[0].includes("preloadHlsEngine"),
    "handleQuickPlay must keep preloadHlsEngine() on explicit quick play"
  );
});
