const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  isBcryptHash,
  hashPassword,
  verifyPassword,
  createSessionToken,
  tokensEqual,
} = require("../auth");

describe("admin password hashing", () => {
  it("detects bcrypt hashes and rejects plaintext", () => {
    const hash = hashPassword("admin123");
    assert.equal(isBcryptHash(hash), true);
    assert.equal(isBcryptHash("admin123"), false);
    assert.equal(isBcryptHash(""), false);
    assert.equal(isBcryptHash(null), false);
  });

  it("verifies the correct password and rejects a wrong one", () => {
    const hash = hashPassword("admin123");
    assert.equal(verifyPassword("admin123", hash), true);
    assert.equal(verifyPassword("wrong", hash), false);
    assert.equal(verifyPassword("", hash), false);
    assert.equal(verifyPassword("admin123", "admin123"), false);
  });

  it("does not treat the stored hash as the password", () => {
    const hash = hashPassword("secret-pass");
    assert.equal(verifyPassword(hash, hash), false);
  });
});

describe("admin session tokens", () => {
  it("creates a long random token that is not the password", () => {
    const token = createSessionToken();
    assert.equal(typeof token, "string");
    assert.ok(token.length >= 32);
    assert.notEqual(token, "admin123");
    assert.notEqual(createSessionToken(), token);
  });

  it("compares tokens safely and rejects missing values", () => {
    const token = createSessionToken();
    assert.equal(tokensEqual(token, token), true);
    assert.equal(tokensEqual(token, createSessionToken()), false);
    assert.equal(tokensEqual(token, "short"), false);
    assert.equal(tokensEqual("", token), false);
    assert.equal(tokensEqual(null, token), false);
  });
});
