const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizePhoneDigits,
  canonicalPhone,
  phonesMatch,
  parsePhoneList,
  isListedPhone,
} = require("../phone");

describe("phone matching", () => {
  it("strips symbols and spaces", () => {
    assert.equal(normalizePhoneDigits("+91 63690 59525"), "916369059525");
  });

  it("treats empty and junk as empty", () => {
    assert.equal(normalizePhoneDigits(""), "");
    assert.equal(normalizePhoneDigits(null), "");
    assert.equal(canonicalPhone("abc"), "");
  });

  it("matches 10-digit agent phone with WhatsApp 91 prefix", () => {
    assert.equal(phonesMatch("6369059525", "916369059525"), true);
  });

  it("matches formatted numbers", () => {
    assert.equal(phonesMatch("+91-63690-59525", "6369059525"), true);
  });

  it("matches identical 10-digit numbers", () => {
    assert.equal(phonesMatch("6369059525", "6369059525"), true);
  });

  it("rejects different numbers", () => {
    assert.equal(phonesMatch("6369059525", "919876543210"), false);
  });

  it("does not match empty values", () => {
    assert.equal(phonesMatch("", "6369059525"), false);
    assert.equal(phonesMatch("6369059525", null), false);
  });

  it("does not treat short numbers as last-10 matches", () => {
    assert.equal(canonicalPhone("12345"), "12345");
    assert.equal(phonesMatch("12345", "9912345"), false);
  });

  it("parses admin allow-list and matches 91 prefix", () => {
    assert.deepEqual(parsePhoneList("6369059525, +91 99999 11111"), [
      "6369059525",
      "9999911111",
    ]);
    assert.equal(isListedPhone("916369059525", "6369059525"), true);
    assert.equal(isListedPhone("911111111111", "6369059525"), false);
  });
});
