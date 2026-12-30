import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEV_SESSION_SECRET,
  MIN_SESSION_SECRET_LENGTH,
  resolvePort,
  resolvePublicUrl,
  resolveRegistrationMode,
  resolveSessionSecret,
} from "./util.js";

const strong = "a".repeat(MIN_SESSION_SECRET_LENGTH);

describe("resolveSessionSecret", () => {
  it("allows placeholders when COOKIE_SECURE is false", () => {
    const secret = resolveSessionSecret({
      sessionSecret: DEV_SESSION_SECRET,
      cookieSecure: false,
    });
    assert.equal(secret, DEV_SESSION_SECRET);
  });

  it("rejects placeholders when COOKIE_SECURE is true", () => {
    assert.throws(
      () =>
        resolveSessionSecret({
          sessionSecret: "secret",
          cookieSecure: true,
        }),
      /SESSION_SECRET is required/,
    );
    assert.throws(
      () =>
        resolveSessionSecret({
          sessionSecret: "replace-with-long-random-value",
          cookieSecure: true,
        }),
      /SESSION_SECRET is required/,
    );
  });

  it("rejects short secrets when COOKIE_SECURE is true", () => {
    assert.throws(
      () =>
        resolveSessionSecret({
          sessionSecret: "not-a-placeholder-but-short",
          cookieSecure: true,
        }),
      /SESSION_SECRET is required/,
    );
  });

  it("accepts a long secret when COOKIE_SECURE is true", () => {
    assert.equal(
      resolveSessionSecret({ sessionSecret: strong, cookieSecure: true }),
      strong,
    );
  });
});

describe("resolveRegistrationMode", () => {
  it("treats unset, empty, and bootstrap as first-run bootstrap", () => {
    assert.equal(resolveRegistrationMode(undefined), "bootstrap");
    assert.equal(resolveRegistrationMode(""), "bootstrap");
    assert.equal(resolveRegistrationMode("bootstrap"), "bootstrap");
  });

  it("accepts true and false", () => {
    assert.equal(resolveRegistrationMode("true"), "open");
    assert.equal(resolveRegistrationMode("false"), "closed");
  });

  it("rejects unknown values", () => {
    assert.throws(() => resolveRegistrationMode("yes"), /ALLOW_REGISTRATION/);
  });
});

describe("resolvePublicUrl", () => {
  const read = (publicBaseUrl: string | undefined, cookieSecure = false) =>
    resolvePublicUrl({ publicBaseUrl, cookieSecure });

  it("keeps only the origin", () => {
    assert.equal(read("https://lists.example.com/"), "https://lists.example.com");
    assert.equal(read(" http://192.168.1.20:3000/lists "), "http://192.168.1.20:3000");
  });

  it("does without one that is missing or no web address", () => {
    for (const raw of [undefined, "", "lists.example.com", "javascript:alert(1)"]) {
      assert.equal(read(raw), undefined);
      assert.equal(read(raw, true), undefined);
    }
  });
});

describe("resolvePort", () => {
  it("is 3000 unless it says something else", () => {
    assert.equal(resolvePort(undefined), 3000);
    assert.equal(resolvePort(""), 3000);
    assert.equal(resolvePort("8080"), 8080);
    assert.throws(() => resolvePort("0"), /ANNOUNCE_PORT/);
    assert.throws(() => resolvePort("http"), /ANNOUNCE_PORT/);
  });
});
