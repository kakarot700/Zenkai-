import test from "node:test";
import assert from "node:assert/strict";
import { normalizeEmail, validateAuthInput } from "../../src/lib/authValidation";

test("normalizes email addresses for consistent login", () => {
  assert.equal(normalizeEmail("  USER@Example.COM "), "user@example.com");
});

test("requires a valid email address", () => {
  assert.equal(validateAuthInput({ mode: "signin", email: "not-an-email", password: "long-password" }), "Enter a valid email address.");
});

test("rejects passwords shorter than eight characters", () => {
  assert.equal(validateAuthInput({ mode: "signup", email: "user@example.com", password: "short", displayName: "A User" }), "Use a password with at least 8 characters.");
});

test("requires a display name for account creation", () => {
  assert.equal(validateAuthInput({ mode: "signup", email: "user@example.com", password: "long-password", displayName: "  " }), "Enter a display name.");
});

test("accepts valid sign-in and sign-up credentials", () => {
  assert.equal(validateAuthInput({ mode: "signin", email: "user@example.com", password: "password123" }), null);
  assert.equal(validateAuthInput({ mode: "signup", email: "user@example.com", password: "password123", displayName: "A User" }), null);
});