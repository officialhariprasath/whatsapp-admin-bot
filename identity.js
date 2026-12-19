const { normalizePhoneDigits } = require("./phone");

function normalizeUsername(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function isValidUsername(value) {
  return /^[a-z0-9._]{3,32}$/.test(normalizeUsername(value));
}

function looksLikePhone(value) {
  const digits = normalizePhoneDigits(value);
  return digits.length >= 10;
}

function loginIdentifier(body = {}) {
  return String(body.identifier || body.username || body.phone || "").trim();
}

module.exports = {
  normalizeUsername,
  isValidUsername,
  looksLikePhone,
  loginIdentifier,
};
