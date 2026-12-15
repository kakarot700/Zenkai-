import test from "node:test";
import assert from "node:assert/strict";
import { resolveAuthRedirectUrl } from "../../src/lib/authRedirect";

test("web auth returns to the configured Zenkai origin without a trailing slash", () => {
  assert.equal(resolveAuthRedirectUrl(false, "https://zenkai.devs.surf/"), "https://zenkai.devs.surf");
});

test("native auth returns through the registered Zenkai deep link", () => {
  assert.equal(resolveAuthRedirectUrl(true, "https://zenkai.devs.surf"), "zenkai://login-callback/");
});