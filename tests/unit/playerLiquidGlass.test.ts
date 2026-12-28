import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (relPath: string) =>
  readFileSync(new URL(`../../${relPath}`, import.meta.url), "utf8");

const PLAYER_FILES = [
  "src/components/NativePlayer.tsx",
  "src/components/player/PlayerClock.tsx",
  "src/components/player/PlayerMenus.tsx",
  "src/components/player/PlayerStatsOverlay.tsx",
  "src/components/player/PlayerSubtitleOverlay.tsx",
  "src/components/player/PlayerTimeline.tsx",
  "src/lib/playerSettings.ts",
  "src/components/OtakuPlayer.tsx",
];

test("player files use zero ad-hoc backdrop-blur utilities and zero inline backdropFilter styles", () => {
  for (const relPath of PLAYER_FILES) {
    const src = read(relPath);
    assert.equal(
      /backdrop-blur-/.test(src),
      false,
      `${relPath} should not contain ad-hoc backdrop-blur-* utilities`
    );
    assert.equal(
      /\b(?:Webkit)?backdropFilter\b/.test(src),
      false,
      `${relPath} should not contain inline backdropFilter styles`
    );
  }

  const watchAnime = read("src/pages/WatchAnime.tsx");
  const miniStart = watchAnime.indexOf('aria-label="Expand miniplayer"');
  const miniEnd = watchAnime.indexOf("Finding the fastest server");
  assert.ok(miniStart > 0 && miniEnd > miniStart);
  const miniSlice = watchAnime.slice(miniStart, miniEnd);
  assert.equal(/backdrop-blur-/.test(miniSlice), false, "WatchAnime miniplayer buttons must not use backdrop-blur-*");
  assert.ok(miniSlice.includes("liquid-player-pill"), "WatchAnime miniplayer buttons should use liquid-player-pill");
});

test("PlayerMenus uses Liquid Glass sheets, popovers, and segmented controls without solid white blocks", () => {
  const menus = read("src/components/player/PlayerMenus.tsx");
  assert.equal(menus.includes("bg-white text-[#121728]"), false);
  assert.ok(menus.includes("liquid-sheet"));
  assert.ok(menus.includes("liquid-popover"));
  assert.ok(menus.includes("liquid-player-menu"));
  assert.ok(menus.includes("liquid-segmented"));
  assert.ok(menus.includes("liquid-segment"));
});

test("OtakuPlayer has no legacy bg-red-600 classes or crimson shadow values", () => {
  const otaku = read("src/components/OtakuPlayer.tsx");
  assert.equal(/\bbg-red-600\b/.test(otaku), false);
  assert.equal(otaku.includes("220,38,38"), false);
  assert.ok(otaku.includes("liquid-player-pill"));
});

test("PlayerTimeline and PlayerStatsOverlay use Liquid Glass and CSS tokens instead of amber/cyan/emerald utilities", () => {
  const timeline = read("src/components/player/PlayerTimeline.tsx");
  const stats = read("src/components/player/PlayerStatsOverlay.tsx");
  assert.equal(/\b(?:amber|cyan|emerald)-/.test(timeline), false);
  assert.equal(/\b(?:amber|cyan|emerald)-/.test(stats), false);
  assert.ok(timeline.includes("liquid-player-pill"));
  assert.ok(stats.includes("liquid-player-pill"));
  assert.ok(stats.includes("var(--success)"));
});

test("liquid-glass.css defines player modifiers and includes them in Lite Glass and accessibility overrides", () => {
  const css = read("src/liquid-glass.css");
  assert.ok(css.includes(".liquid-player-pill {"));
  assert.ok(css.includes(".liquid-subtitle-glass {"));
  assert.ok(css.includes(':root[data-lite-glass="on"] .liquid-player-pill'));
  assert.ok(css.includes(':root[data-lite-glass="on"] .liquid-player-pill--soft'));
  assert.ok(css.includes(':root[data-lite-glass="on"] .liquid-subtitle-glass'));
  assert.ok(css.includes(':root[data-lite-glass="on"] .watch-player__exit'));

  const reducedTransparencyBlock = css.slice(
    css.indexOf("@media (prefers-reduced-transparency: reduce)"),
    css.indexOf("@supports not")
  );
  assert.ok(reducedTransparencyBlock.includes(".liquid-player-pill"));
  assert.ok(reducedTransparencyBlock.includes(".liquid-subtitle-glass"));
  assert.ok(reducedTransparencyBlock.includes(".watch-player__exit"));

  const supportsBlock = css.slice(
    css.indexOf("@supports not"),
    css.indexOf("@media (forced-colors: active)")
  );
  assert.ok(supportsBlock.includes(".liquid-player-pill"));
  assert.ok(supportsBlock.includes(".liquid-subtitle-glass"));
  assert.ok(supportsBlock.includes(".watch-player__exit"));

  const forcedColorsBlock = css.slice(
    css.indexOf("@media (forced-colors: active)"),
    css.indexOf(".liquid-navigation .liquid-segment")
  );
  assert.ok(forcedColorsBlock.includes(".liquid-subtitle-glass"));
  assert.ok(forcedColorsBlock.includes(".watch-player__exit"));
  assert.ok(forcedColorsBlock.includes(".liquid-player-pill:focus-visible"));
});
