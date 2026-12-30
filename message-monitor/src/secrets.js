import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Reads a random secret from `file`, creating it on first use. */
export function loadOrCreateSecret(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  const value = fs.readFileSync(file, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error(`Invalid secret file: ${path.basename(file)}`);
  return value;
}

/** AES-256-GCM. Output layout: iv (12) | tag (16) | ciphertext. */
export function createCipher(hexKey) {
  const key = Buffer.from(hexKey, "hex");
  if (key.length !== 32) throw new Error("Session key must be 32 bytes");
  return {
    encrypt(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    },
    decrypt(blob) {
      const buf = Buffer.from(blob);
      const d = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
    },
  };
}
