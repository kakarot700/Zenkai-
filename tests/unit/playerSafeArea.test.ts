import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../../src/liquid-glass.css", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const nativePlayer = readFileSync(new URL("../../src/components/NativePlayer.tsx", import.meta.url), "utf8");
const playerTimeline = readFileSync(new URL("../../src/components/player/PlayerTimeline.tsx", import.meta.url), "utf8");
const playerMenus = readFileSync(new URL("../../src/components/player/PlayerMenus.tsx", import.meta.url), "utf8");
const playerStats = readFileSync(new URL("../../src/components/player/PlayerStatsOverlay.tsx", import.meta.url), "utf8");
const playerSubtitles = readFileSync(new URL("../../src/components/player/PlayerSubtitleOverlay.tsx", import.meta.url), "utf8");
const watchAnime = readFileSync(new URL("../../src/pages/WatchAnime.tsx", import.meta.url), "utf8");

test("index.html keeps viewport-fit=cover enabled for safe-area insets", () => {
  assert.match(indexHtml, /viewport-fit=cover/);
});

test("liquid-glass.css initializes player safe-area tokens to 0px and overrides inside @supports", () => {
  for (const token of [
    "--player-safe-top",
    "--player-safe-right",
    "--player-safe-bottom",
    "--player-safe-left",
  ]) {
    assert.match(css, new RegExp(`${token}:\\s*0px;`), `${token} defaults to 0px`);
  }

  const supportsIdx = css.indexOf("@supports (padding: env(safe-area-inset-top))");
  assert.ok(supportsIdx !== -1, "@supports guard exists for env(safe-area-inset-top)");
  const supportsBlock = css.slice(supportsIdx, supportsIdx + 1800);

  assert.match(supportsBlock, /\.native-player\[data-fullscreen="true"\]/);
  assert.match(supportsBlock, /\.native-player:fullscreen/);
  assert.match(supportsBlock, /\.watch-player\.watch-player--landscape/);

  // 90deg clockwise rotation remapping
  const landscapeIdx = supportsBlock.indexOf(".watch-player.watch-player--landscape");
  const landscapeBlock = supportsBlock.slice(landscapeIdx, supportsBlock.indexOf("}", landscapeIdx) + 1);
  assert.match(landscapeBlock, /--player-safe-top:\s*env\(safe-area-inset-right,\s*0px\)/);
  assert.match(landscapeBlock, /--player-safe-right:\s*env\(safe-area-inset-bottom,\s*0px\)/);
  assert.match(landscapeBlock, /--player-safe-bottom:\s*env\(safe-area-inset-left,\s*0px\)/);
  assert.match(landscapeBlock, /--player-safe-left:\s*env\(safe-area-inset-top,\s*0px\)/);
});

test("player overlays consume safe-area helper classes", () => {
  assert.match(nativePlayer, /player-top-bar/);
  assert.match(nativePlayer, /player-bottom-dock/);
  assert.match(nativePlayer, /player-unlock-pill/);
  assert.match(nativePlayer, /player-skip-pill/);
  assert.match(playerStats, /player-stats-card/);
  assert.match(playerSubtitles, /player-subtitle-overlay/);
  assert.match(playerMenus, /player-mobile-sheet/);
  assert.match(playerMenus, /player-desktop-popover/);
});

test("audited player controls have zero sub-44px height classes", () => {
  // NativePlayer: top bar + bottom dock + skip pill have no h-9/h-10/min-h-[38px] on buttons
  const controlsSection = nativePlayer.slice(nativePlayer.indexOf("Screen Locked unlock pill"));
  const sub44Native = controlsSection.match(/<button[\s\S]*?className=(?:"[^"]*"|\{`[^`]*`\})/g) ?? [];
  for (const btn of sub44Native) {
    assert.doesNotMatch(
      btn,
      /\b(?:h-[6-9]|h-10|min-h-\[(?:3[0-9]|4[0-3])px\])\b/,
      `Sub-44px class found in NativePlayer button: ${btn.slice(0, 140)}`
    );
  }

  // PlayerTimeline slider uses h-11 (44px)
  assert.match(playerTimeline, /role="slider"[\s\S]*?className="[^"]*\bh-11\b/);
  assert.doesNotMatch(playerTimeline, /role="slider"[\s\S]*?className="[^"]*\bh-[6-9]\b/);

  // PlayerStatsOverlay Copy & Close buttons use h-11
  assert.doesNotMatch(playerStats, /\bh-[6-9]\b|\bh-10\b/);

  // PlayerMenus subtitle +/- and sheet/popover close buttons use h-11 w-11
  for (const label of [
    'aria-label="Decrease subtitle size"',
    'aria-label="Increase subtitle size"',
    "aria-label={`Close ${MENU_TITLE[menu]}`}",
  ]) {
    let pos = 0;
    let count = 0;
    while ((pos = playerMenus.indexOf(label, pos)) !== -1) {
      const snippet = playerMenus.slice(pos, pos + 260);
      assert.match(snippet, /\bh-11\b/, `Expected h-11 on ${label}`);
      assert.match(snippet, /\bw-11\b/, `Expected w-11 on ${label}`);
      pos += label.length;
      count += 1;
    }
    assert.ok(count > 0, `Found at least one ${label}`);
  }

  // WatchAnime miniplayer Expand and Close buttons use >= 44px classes
  const miniIdx = watchAnime.indexOf('aria-label="Expand miniplayer"');
  assert.ok(miniIdx !== -1);
  const miniBlock = watchAnime.slice(miniIdx, miniIdx + 700);
  assert.doesNotMatch(miniBlock, /\bh-7\b/);
  assert.match(miniBlock, /\bmin-h-11\b/);
  assert.match(miniBlock, /\bh-11 w-11\b/);
});
