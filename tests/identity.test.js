const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeUsername,
  isValidUsername,
  looksLikePhone,
  loginIdentifier,
} = require("../identity");

describe("username helpers", () => {
  it("normalizes username case and spaces", () => {
    assert.equal(normalizeUsername("  Hari.Admin "), "hari.admin");
  });

  it("accepts letters, numbers, dot, underscore", () => {
    assert.equal(isValidUsername("admin"), true);
    assert.equal(isValidUsername("agent_01"), true);
    assert.equal(isValidUsername("6369059525"), true);
  });

  it("rejects short or invalid usernames", () => {
    assert.equal(isValidUsername("ab"), false);
    assert.equal(isValidUsername("bad name"), false);
    assert.equal(isValidUsername(""), false);
  });

  it("detects phone-like login values", () => {
    assert.equal(looksLikePhone("6369059525"), true);
    assert.equal(looksLikePhone("+91 63690 59525"), true);
    assert.equal(looksLikePhone("admin"), false);
  });

  it("reads identifier, username, or phone from the login body", () => {
    assert.equal(loginIdentifier({ identifier: "admin" }), "admin");
    assert.equal(loginIdentifier({ username: "agent01" }), "agent01");
    assert.equal(loginIdentifier({ phone: "6369059525" }), "6369059525");
  });
});
