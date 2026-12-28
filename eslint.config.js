import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";

/**
 * The rules that catch the bugs this codebase has actually had.
 *
 * `react-hooks` is the point of the whole file: every bug in the player so far
 * has been a dependency array that did not describe what the effect read (a
 * resolve that never aborted, a watchdog that stood down for the wrong flag).
 * TypeScript cannot see those — the array is just data — so this is the only
 * tool that can.
 *
 * It is deliberately not a style linter. Formatting is not a review topic
 * here, and a wall of quotes/semicolons findings hides the four that matter.
 */
export default tseslint.config(
  {
    ignores: ["dist", "dev-dist", "public", "android", "coverage", "playwright-report", "test-results", "node_modules"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.{ts,tsx}", "api/**/*.ts"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
      // `any` is used on purpose at the provider boundary (payloads arrive in
      // shapes nobody documented) and the casts are load-bearing there.
      "@typescript-eslint/no-explicit-any": "off",
      // Unused *arguments* in a handler signature are how a React callback
      // says "I take the second one"; the TS compiler already flags locals.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // An empty catch is a documented decision throughout this repo.
      "no-empty": ["error", { allowEmptyCatch: true }],
      // Stripping control characters out of a filename is the whole point of
      // the one regex that matches them.
      "no-control-regex": "off",
    },
  },
  {
    files: ["tests/**/*.{ts,tsx}", "scripts/**/*.{mjs,ts}", "*.config.ts"],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // Tests stand in for the network, so they build fake shapes constantly.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-require-imports": "off",
    },
  },
);
