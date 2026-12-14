/**
 * Playwright's `globalSetup` when `dist/` is absent.
 *
 * The browser suite serves `dist/index.html` through a route handler, so a
 * checkout that has never been built fails inside the fixture with a stack
 * trace about a missing file — which reads like a broken test. Running the
 * build is the fix, so say that.
 */
export default function missingBuild(): void {
  throw new Error(
    "dist/index.html is missing — the browser suite serves the built app.\n" +
      "Run `npm run build` first, or `npm run test:e2e`, which does both."
  );
}
