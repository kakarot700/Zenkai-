import { deferred, edges, expect, go, show, test } from "./app";

test("Back and palette navigation replace the Browse draft, not the destination", async ({ app, page }) => {
  await app("/browse?q=initial");
  const input = page.getByRole("textbox", { name: /Search by title/ });
  await input.fill("second");
  await expect(page).toHaveURL(/q=second$/);
  await page.evaluate(() => history.back());
  await expect(input).toHaveValue("initial");
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Search and navigation" });
  await palette.getByRole("textbox").fill("third");
  await palette.getByRole("button", { name: /Search the full catalog/ }).click();
  await expect(input).toHaveValue("third");
  await input.press("Shift+Slash");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toHaveCount(0);
  await expect(page).toHaveURL(/q=third%3F/);
  const skip = page.getByRole("link", { name: "Skip to content" });
  await skip.focus();
  await skip.press("Enter");
  await expect(page.locator("#main")).toBeFocused();
  await expect(page).toHaveURL(/#\/browse\?q=third%3F/);
});

test("late palette responses cannot replace the current keyboard selection", async ({ app, page }) => {
  const started = deferred(), release = deferred();
  await app("/browse", { graphql: async ({ variables: { s, limit } }) => {
    if (limit === 7 && s.query === "old") { started.resolve(); await release.promise; return edges([show("old", "Old result")]); }
    if (limit === 7 && s.query === "new") return edges([show("new", "New result")]);
  } });
  await page.getByRole("button", { name: "Search anime" }).click();
  const palette = page.getByRole("dialog", { name: "Search and navigation" });
  const input = palette.getByRole("textbox");
  await input.fill("old"); await started.promise;
  await input.fill("new");
  await expect(palette.getByText("New result")).toBeVisible();
  const delivered = page.waitForResponse((r) => r.request().postData()?.includes('"old"') === true);
  release.resolve(); await (await delivered).finished();
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(palette.getByText("Old result")).toHaveCount(0);
  await input.press("Enter");
  await expect(page).toHaveURL(/#\/anime\/new$/);
});

test("composer mic performs recognition and surprise requests a new pick on each visit", async ({ app, page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "SpeechRecognition", { value: class {
      onresult?: (e: unknown) => void; onend?: () => void;
      start() { this.onresult?.({ results: [[{ transcript: "spoken title" }]] }); this.onend?.(); }
      abort() { this.onend?.(); }
    } });
  });
  let picks = 0;
  await app("/browse", { graphql: ({ variables }) => variables.s?.sortBy === "Random" ? edges([show(`pick-${++picks}`)]) : undefined });
  await page.getByRole("button", { name: "Voice search" }).click();
  await expect(page).toHaveURL(/q=spoken\+title$/);
  await go(page, "/surprise"); await expect(page).toHaveURL(/#\/anime\/pick-1$/);
  await go(page, "/surprise"); await expect(page).toHaveURL(/#\/anime\/pick-2$/);
});

test("the full-catalog fallback remains clickable when the command palette has no matches", async ({ app, page }) => {
  await app("/", { graphql: ({ variables }) => variables.s?.query === "unlisted title" ? edges([]) : undefined });
  await page.getByRole("button", { name: "Search anime" }).click();
  const palette = page.getByRole("dialog", { name: "Search and navigation" });
  await palette.getByRole("textbox").fill("unlisted title");
  await expect(palette.getByText('No titles matched "unlisted title"')).toBeVisible();
  await palette.getByRole("button", { name: 'Search the full catalog for "unlisted title"' }).click();
  await expect(page).toHaveURL(/#\/browse\?q=unlisted(?:\+|%20)title$/);
});
