const crypto = require("crypto");
const bcrypt = require("bcryptjs");

const BCRYPT_ROUNDS = 10;

function isBcryptHash(value) {
  return typeof value === "string" && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(value);
}

function hashPassword(password) {
  return bcrypt.hashSync(String(password || ""), BCRYPT_ROUNDS);
}

function verifyPassword(password, stored) {
  if (!password || !isBcryptHash(stored)) return false;
  return bcrypt.compareSync(String(password), stored);
}

function createSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

function tokensEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

module.exports = {
  isBcryptHash,
  hashPassword,
  verifyPassword,
  createSessionToken,
  tokensEqual,
};
