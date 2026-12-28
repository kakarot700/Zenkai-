import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (relPath: string) =>
  readFileSync(new URL(`../../${relPath}`, import.meta.url), "utf8");

const MODALS = [
  {
    name: "QuoteCardMakerModal",
    path: "src/components/player/QuoteCardMakerModal.tsx",
    testId: "quote-card-maker-modal",
    requireAriaModal: true,
  },
  {
    name: "ByosTheaterModal",
    path: "src/components/player/ByosTheaterModal.tsx",
    testId: "byos-theater-modal",
    requireAriaModal: true,
  },
  {
    name: "CompanionRemoteDrawer",
    path: "src/components/CompanionRemoteDrawer.tsx",
    testId: "companion-remote-drawer",
    requireAriaModal: false,
  },
] as const;

for (const modal of MODALS) {
  test(`${modal.name} registers capture-phase Escape dismissal and cleans up`, () => {
    const src = read(modal.path);

    assert.ok(
      src.includes('event.key !== "Escape"') || src.includes('event.key === "Escape"'),
      `${modal.name} should handle the Escape key`
    );
    assert.ok(
      src.includes("event.preventDefault()"),
      `${modal.name} should call event.preventDefault() on Escape`
    );
    assert.ok(
      src.includes("event.stopPropagation()"),
      `${modal.name} should call event.stopPropagation() on Escape`
    );
    assert.ok(
      src.includes("onClose()"),
      `${modal.name} should invoke onClose() on Escape`
    );
    assert.ok(
      /window\.addEventListener\(\s*"keydown"\s*,\s*onKeyDown\s*,\s*true\s*\)/.test(src),
      `${modal.name} should attach a capture-phase keydown listener on window`
    );
    assert.ok(
      /window\.removeEventListener\(\s*"keydown"\s*,\s*onKeyDown\s*,\s*true\s*\)/.test(src),
      `${modal.name} should remove the capture-phase keydown listener on cleanup`
    );
    // Ensure the Escape effect is registered before any early `if (!open) return null;`
    const earlyReturnIdx = src.indexOf("if (!open) return null;");
    const listenerIdx = src.indexOf('window.addEventListener("keydown", onKeyDown, true)');
    assert.ok(
      earlyReturnIdx > 0 && listenerIdx > 0 && listenerIdx < earlyReturnIdx,
      `${modal.name} must register its Escape useEffect before the early return`
    );
  });

  test(`${modal.name} wires useOverlayFocusTrap on the dialog panel`, () => {
    const src = read(modal.path);

    assert.ok(
      src.includes('import { useOverlayFocusTrap } from "@/components/player/useOverlayFocusTrap"'),
      `${modal.name} should import useOverlayFocusTrap`
    );
    assert.ok(
      /useOverlayFocusTrap\(\s*\{\s*open\s*,\s*containerRef:\s*dialogPanelRef\s*\}\s*\)/.test(src),
      `${modal.name} should call useOverlayFocusTrap({ open, containerRef: dialogPanelRef })`
    );
    assert.ok(
      src.includes("ref={dialogPanelRef}"),
      `${modal.name} should attach ref={dialogPanelRef} to the dialog panel`
    );
    assert.ok(
      src.includes("tabIndex={-1}"),
      `${modal.name} should set tabIndex={-1} on the dialog panel`
    );
    assert.ok(
      src.includes("outline-none"),
      `${modal.name} should include outline-none on the focusable dialog panel`
    );
    assert.ok(
      src.includes('data-player-overlay="true"') &&
        src.includes(`data-testid="${modal.testId}"`) &&
        src.includes('role="dialog"') &&
        (!modal.requireAriaModal || src.includes('aria-modal="true"')),
      `${modal.name} should preserve dialog ARIA and data-player-overlay attributes`
    );
  });
}

test("NativePlayer includes quoteCardOpen and companionRemoteOpen in overlay helpers and Escape handler", () => {
  const src = read("src/components/NativePlayer.tsx");

  const blockingMatch = src.match(/const hasBlockingOverlay =([\s\S]*?);/);
  assert.ok(blockingMatch, "hasBlockingOverlay should be defined in NativePlayer");
  assert.ok(
    blockingMatch[1].includes("quoteCardOpen") && blockingMatch[1].includes("companionRemoteOpen"),
    "hasBlockingOverlay should include quoteCardOpen and companionRemoteOpen"
  );

  const closeAllMatch = src.match(/const closeAllOverlays = useCallback\(\(\) => \{([\s\S]*?)\}, \[\]\);/);
  assert.ok(closeAllMatch, "closeAllOverlays should be defined in NativePlayer");
  assert.ok(
    closeAllMatch[1].includes("setQuoteCardOpen(false)") &&
      closeAllMatch[1].includes("setCompanionRemoteOpen(false)"),
    "closeAllOverlays should close quoteCardOpen and companionRemoteOpen"
  );

  const toggleMatch = src.match(
    /const toggleMenuExclusive = useCallback\(\(target: ActiveMenu\) => \{([\s\S]*?)\}, \[\]\);/
  );
  assert.ok(toggleMatch, "toggleMenuExclusive should be defined in NativePlayer");
  assert.ok(
    toggleMatch[1].includes("setQuoteCardOpen(false)") &&
      toggleMatch[1].includes("setCompanionRemoteOpen(false)"),
    "toggleMenuExclusive should close quoteCardOpen and companionRemoteOpen"
  );

  const escapeMatch = src.match(/if \(key === "escape" && !locked\) \{([\s\S]*?)\n {6}\}/);
  assert.ok(escapeMatch, "NativePlayer Escape handler should exist");
  assert.ok(
    escapeMatch[1].includes("if (quoteCardOpen)") &&
      escapeMatch[1].includes("setQuoteCardOpen(false)") &&
      escapeMatch[1].includes("if (companionRemoteOpen)") &&
      escapeMatch[1].includes("setCompanionRemoteOpen(false)"),
    "NativePlayer Escape handler should dismiss quoteCardOpen and companionRemoteOpen"
  );
});
