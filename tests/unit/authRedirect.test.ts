import test from "node:test";
import assert from "node:assert/strict";
import {
  isPasswordRecoveryRedirect,
  resolveAuthRedirectUrl,
} from "../../src/lib/authRedirect";

test("web auth returns to the configured Zenkai origin without a trailing slash", () => {
  assert.equal(resolveAuthRedirectUrl(false, "https://zenkai.devs.surf/"), "https://zenkai.devs.surf");
});

test("native auth returns through the registered Zenkai deep link", () => {
  assert.equal(resolveAuthRedirectUrl(true, "https://zenkai.devs.surf"), "zenkai://login-callback/");
});

test("native password recovery keeps its intent in the deep-link query", () => {
  assert.equal(
    resolveAuthRedirectUrl(true, "https://zenkai.devs.surf", "recovery"),
    "zenkai://login-callback/?flow=recovery",
  );
});

test("native password-recovery callbacks can be distinguished after PKCE exchange", () => {
  assert.equal(isPasswordRecoveryRedirect("zenkai://login-callback/?flow=recovery&code=abc"), true);
  assert.equal(isPasswordRecoveryRedirect("zenkai://login-callback/?code=abc"), false);
  assert.equal(isPasswordRecoveryRedirect("not a url"), false);
});

test("web reset redirects remain on the normal web origin", () => {
  assert.equal(
    resolveAuthRedirectUrl(false, "https://zenkai.devs.surf/", "recovery"),
    "https://zenkai.devs.surf",
  );
});
