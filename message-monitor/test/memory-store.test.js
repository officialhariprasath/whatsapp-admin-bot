import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { openMemoryStore } from "../src/memory-store.js";
import { createCipher } from "../src/secrets.js";

const key = () => createCipher(crypto.randomBytes(32).toString("hex"));

function fakeDb() {
  const rows = new Map();
  return {
    rows,
    all: () => [...rows.values()],
    persist({ wipe, rows: changes }) {
      if (wipe) rows.clear();
      for (const r of changes) {
        if (r[2] === null) rows.delete(`${r[0]}|${r[1]}`);
        else rows.set(`${r[0]}|${r[1]}`, r);
      }
    },
  };
}

test("memory store survives a restart through persisted rows", async () => {
  const db = fakeDb();
  const cipher = key();
  const a = openMemoryStore([], cipher, db.persist);
  const s = a.load();
  s.state.creds.me = { id: "marker@s.whatsapp.net" };
  s.saveCreds();
  s.state.keys.set({ session: { one: Buffer.from("hello") }, "lid-mapping": { x: "y", z: "w" } });
  s.state.keys.set({ "lid-mapping": { x: null } });
  await new Promise((r) => setImmediate(r));
  assert.equal(db.rows.size, 3);
  assert.ok(!db.all().some((r) => Buffer.from(r[2], "base64").includes("marker")));

  const b = openMemoryStore(db.all(), cipher, db.persist);
  const t = b.load();
  assert.equal(t.state.creds.me.id, "marker@s.whatsapp.net");
  assert.equal(Buffer.from(t.state.keys.get("session", ["one"]).one).toString(), "hello");
  const ids = [];
  for await (const id of t.state.keys.listIds("lid-mapping")) ids.push(id);
  assert.deepEqual(ids, ["z"]);
  t.release();
  t.state.keys.set({ "lid-mapping": { late: "1" } });
  b.wipe();
  assert.equal(db.rows.size, 0);
});

test("memory store discards a session saved with another key", () => {
  const db = fakeDb();
  const a = openMemoryStore([], key(), db.persist);
  a.load().saveCreds();
  a.flush();
  const b = openMemoryStore(db.all(), key(), db.persist);
  assert.equal(db.rows.size, 0);
  assert.ok(b.load().state.creds.noiseKey);
});
