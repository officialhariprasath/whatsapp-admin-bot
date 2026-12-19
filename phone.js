function normalizePhoneDigits(phone) {
  return String(phone || "").replace(/\D/g, "");
}

/** India-friendly match: compare last 10 digits when both numbers are long enough. */
function canonicalPhone(phone) {
  const digits = normalizePhoneDigits(phone);
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

function phonesMatch(a, b) {
  const left = canonicalPhone(a);
  const right = canonicalPhone(b);
  if (!left || !right) return false;
  return left === right;
}

function parsePhoneList(value) {
  return String(value || "")
    .split(",")
    .map((p) => canonicalPhone(p))
    .filter(Boolean);
}

function isListedPhone(phone, listValue) {
  const target = canonicalPhone(phone);
  if (!target) return false;
  return parsePhoneList(listValue).includes(target);
}

module.exports = {
  normalizePhoneDigits,
  canonicalPhone,
  phonesMatch,
  parsePhoneList,
  isListedPhone,
};
