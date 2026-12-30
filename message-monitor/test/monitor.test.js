import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { openAuthStore } from "../src/auth-store.js";
import { createConnection } from "../src/connection.js";
import { createCipher, loadOrCreateSecret } from "../src/secrets.js";
import { createServer } from "../src/server.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-test-"));
const cipher = createCipher(loadOrCreateSecret(path.join(dir, "k.key")));
const store = openAuthStore(path.join(dir, "auth.db"), cipher);
after(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => store.wipe());

const tick = () => new Promise((r) => setImmediate(r));
const closed = (statusCode, initiatedBy = "server") => ({ connection: "close", lastDisconnect: { error: { output: { statusCode } }, initiatedBy } });

function setup(opts = {}) {
  const socks = [];
  const conn = createConnection({
    store,
    renderQr: async (t) => `img:${t}`,
    ...opts,
    makeSocket: ({ creds }) => {
      const s = {
        ev: new EventEmitter(),
        ws: new EventEmitter(),
        requestPairingCode: async (phone) => {
          s.pairedWith = phone;
          if (opts.pairError) throw opts.pairError;
          Object.assign(creds, { me: { id: `${phone}@s.whatsapp.net`, name: "~" }, pairingCode: "ABCD1234" });
          s.ev.emit("creds.update", creds);
          return "ABCD1234";
        },
        connect: async () => {},
        destroy: async () => (s.destroyed = true),
        logout: async () => (s.loggedOut = true),
        groupFetchAllParticipating: async () => ({
          b: { id: "b@g.us", subject: "Beta", participants: [{}, {}] },
          a: { id: "a@g.us", subject: "Alpha", size: 5 },
          c: { id: "c@g.us", subject: "Parent", isCommunity: true },
        }),
      };
      socks.push(s);
      return s;
    },
  });
  const emit = async (u) => {
    socks.at(-1).ev.emit("connection.update", u);
    await tick();
    return conn.snapshot();
  };
  const pair = async () => {
    await conn.start();
    await emit({ qr: "abc" });
    socks.at(-1).ev.emit("creds.update", { me: { id: "919000000000:3@s.whatsapp.net", name: "Audit" }, account: { details: Buffer.from([1]) } });
    await emit({ isNewLogin: true });
    await emit(closed(515));
    return emit({ connection: "open" });
  };
  return { conn, socks, emit, pair };
}

test("cipher round-trips and rejects tampering", () => {
  const blob = cipher.encrypt("secret");
  assert.equal(cipher.decrypt(blob), "secret");
  blob[blob.length - 1] ^= 1;
  assert.throws(() => cipher.decrypt(blob));
  assert.throws(() => createCipher(crypto.randomBytes(32).toString("hex")).decrypt(cipher.encrypt("x")));
});

test("auth store persists encrypted values and ignores released writers", async () => {
  const a = store.load();
  a.state.creds.me = { id: "marker-user@s.whatsapp.net" };
  a.saveCreds();
  a.state.keys.set({ session: { one: Buffer.from("hello") }, "lid-mapping": { x: "y" } });
  a.state.keys.set({ "lid-mapping": { x: null } });
  a.release();
  a.state.keys.set({ "lid-mapping": { late: "z" } });
  const b = store.load();
  assert.equal(b.state.creds.me.id, "marker-user@s.whatsapp.net");
  assert.ok(Buffer.isBuffer(b.state.creds.noiseKey.private));
  assert.equal(Buffer.from(b.state.keys.get("session", ["one"]).one).toString(), "hello");
  assert.deepEqual(b.state.keys.get("lid-mapping", ["x", "late"]), {});
  const ids = [];
  for await (const id of b.state.keys.listIds("session")) ids.push(id);
  assert.deepEqual(ids, ["one"]);
  for (const f of fs.readdirSync(dir).filter((f) => f.startsWith("auth.db"))) {
    assert.ok(!fs.readFileSync(path.join(dir, f)).includes("marker-user"));
  }
});

test("QR pairing leads to a connected account with groups", async () => {
  const { conn, socks, emit } = setup();
  assert.equal((await conn.start()).status, "connecting");
  await conn.start();
  assert.equal(socks.length, 1);
  assert.deepEqual([(await emit({ qr: "abc" })).status, conn.snapshot().qr], ["qr", "img:abc"]);
  socks[0].ev.emit("creds.update", { me: { id: "919000000000:3@s.whatsapp.net" }, account: {} });
  assert.equal((await emit({ isNewLogin: true })).qr, null);
  assert.equal((await emit(closed(515))).status, "linking");
  const s = await emit({ connection: "open" });
  assert.equal(s.status, "connected");
  assert.equal(s.account.phone, "+919000000000");
  assert.deepEqual(s.groups.map((g) => [g.name, g.members]), [["Alpha", 5], ["Beta", 2]]);
  assert.equal((await emit(closed(428, "transport"))).status, "reconnecting");
  await conn.stop();
});

test("expired QR and cancel return to disconnected", async () => {
  const { conn, socks, emit } = setup();
  await conn.start();
  await emit({ qr: "abc" });
  const s = await emit(closed(408, "local"));
  assert.equal(s.status, "disconnected");
  assert.match(s.message, /expired/);
  await conn.start();
  assert.equal((await conn.logout()).message, null);
  assert.ok(socks[1].destroyed);
});

test("linked session resumes, survives a takeover, and is wiped on logout", async () => {
  const first = setup();
  await first.pair();
  await first.conn.stop();
  const { conn, socks, emit } = setup();
  await conn.resume();
  assert.equal(conn.snapshot().status, "reconnecting");
  assert.equal((await emit(closed(440))).status, "disconnected");
  assert.equal((await conn.start()).status, "reconnecting");
  await emit({ connection: "open" });
  assert.equal((await conn.logout()).status, "disconnected");
  assert.ok(socks[1].loggedOut);
  assert.equal(store.load().state.creds.me, undefined);
});

test("remote logout wipes the session", async () => {
  const { emit, pair } = setup();
  await pair();
  assert.match((await emit(closed(401))).message, /logged out/);
  assert.equal(store.load().state.creds.me, undefined);
});

test("pairing code links a phone number and ignores later QR updates", async () => {
  const { conn, socks, emit } = setup();
  const first = await conn.pair("+91 90000-00000");
  assert.equal(first.status, "connecting");
  assert.equal(first.pairingPhone, "+919000000000");
  let s = await emit({ qr: "abc" });
  assert.equal(socks[0].pairedWith, "919000000000");
  assert.deepEqual([s.status, s.pairingCode, s.qr, s.account], ["pairing", "ABCD1234", null, null]);
  assert.equal((await emit({ qr: "def" })).status, "pairing");
  socks[0].ev.emit("creds.update", { me: { id: "919000000000:3@s.whatsapp.net" }, account: {} });
  s = await emit({ isNewLogin: true });
  assert.deepEqual([s.status, s.pairingCode], ["linking", null]);
  assert.equal((await emit(closed(515))).status, "linking");
  assert.equal((await emit({ connection: "open" })).status, "connected");
  await assert.rejects(conn.pair("919000000001"), { status: 409 });
  await conn.stop();
});

test("pairing validates the number, limits repeats, and replaces a pending QR", async () => {
  let t = 100000;
  const { conn, socks, emit } = setup({ now: () => t });
  for (const bad of [undefined, "", "123", "0123456789", "91abc0000000", "1".repeat(16), {}]) {
    await assert.rejects(conn.pair(bad), { status: 400 });
  }
  await conn.start();
  await emit({ qr: "abc" });
  await conn.pair("919000000000");
  assert.ok(socks[0].destroyed);
  await emit({ qr: "abc" });
  await conn.logout();
  await assert.rejects(conn.pair("919000000000"), { status: 429 });
  t += 20000;
  assert.equal((await conn.pair("919000000000")).status, "connecting");
  await conn.start();
  assert.ok(socks[2].destroyed, "switching back to QR starts fresh");
  assert.equal((await emit({ qr: "xyz" })).qr, "img:xyz");
  await conn.stop();
});

test("pairing failures and expiry return to disconnected", async () => {
  const limited = setup({ pairError: Object.assign(new Error("rate-overlimit"), { data: 429 }) });
  await limited.conn.pair("919000000000");
  let s = await limited.emit({ qr: "abc" });
  assert.equal(s.status, "disconnected");
  assert.match(s.message, /Too many/);

  const { conn, socks, emit } = setup({ pairCooldownMs: 0, pairTimeoutMs: 20 });
  await conn.pair("919000000000");
  await emit({ qr: "abc" });
  const expiry = closed(408, "local");
  expiry.lastDisconnect.error.message = "QR refs attempts ended";
  s = await emit(expiry);
  assert.equal(s.status, "disconnected");
  assert.match(s.message, /pairing code expired/);
  await conn.pair("919000000000");
  await emit({ qr: "abc" });
  await new Promise((r) => setTimeout(r, 60));
  assert.match(conn.snapshot().message, /pairing code expired/);
  assert.equal(store.load().state.creds.me, undefined);
});

test("entering the code moves to linking and failures are reported", async () => {
  const { conn, socks, emit } = setup({ pairCooldownMs: 0, handshakeMs: 20 });
  const hello = { content: [{ tag: "link_code_companion_reg", attrs: { stage: "primary_hello" } }] };
  const enter = () => socks.at(-1).ws.emit("CB:notification,type:link_code_companion_reg", hello);
  await conn.pair("919000000000");
  await emit({ qr: "abc" });
  enter();
  assert.deepEqual([conn.snapshot().status, conn.snapshot().pairingCode], ["linking", null]);
  socks[0].ev.emit("creds.update", { registered: true });
  assert.match((await emit(closed(428, "transport"))).message, /could not finish/);
  await conn.pair("919000000000");
  await emit({ qr: "abc" });
  enter();
  await new Promise((r) => setTimeout(r, 60));
  assert.match(conn.snapshot().message, /could not finish/);
});

test("cancel never removes a completed link, and saved links are protected", async () => {
  const { conn, emit, pair } = setup();
  await conn.start();
  assert.equal((await conn.cancel()).status, "disconnected");
  await pair();
  assert.equal((await conn.cancel()).status, "connected");
  assert.equal((await emit(closed(515))).status, "linking");
  assert.equal((await emit(closed(428, "transport"))).status, "reconnecting");
  assert.equal((await emit(closed(440))).account.phone, "+919000000000");
  assert.equal((await conn.cancel()).account.phone, "+919000000000");
  await assert.rejects(conn.pair("919000000001"), { status: 409 });
  const out = await conn.logout();
  assert.equal(out.account, null);
  assert.match(out.message, /Linked devices/);
});

test("a replaced session is retried a limited number of times", async () => {
  const { conn, socks, emit, pair } = setup({ replacedRetries: 1, replacedDelayMs: 10 });
  await pair();
  await emit(closed(440));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(conn.snapshot().status, "reconnecting");
  await emit(closed(440));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(socks.length, 2);
  assert.equal(conn.snapshot().status, "disconnected");
});

test("control API requires the token", async () => {
  const { conn } = setup();
  const server = createServer({ connection: conn, token: "t" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/status`)).status, 401);
    const headers = { "x-monitor-token": "t" };
    assert.equal((await (await fetch(`${base}/connect`, { method: "POST", headers })).json()).status, "connecting");
    assert.equal((await fetch(`${base}/nope`, { headers })).status, 404);
    const pair = (body) => fetch(`${base}/pair`, { method: "POST", headers, body });
    const bad = await pair(JSON.stringify({ phone: "12" }));
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /country code/);
    assert.equal((await pair("{oops")).status, 400);
    assert.equal((await pair("x".repeat(5000))).status, 413);
    assert.equal((await (await pair(JSON.stringify({ phone: "919000000000" }))).json()).pairingPhone, "+919000000000");
    await conn.stop();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("loading groups does not trigger another load", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = [];
  const { conn, socks, pair } = setup({ observe: { groups: (g) => seen.push(g.map((x) => x.name)) } });
  await pair();
  const sock = socks.at(-1);
  let calls = 0;
  sock.groupFetchAllParticipating = async () => {
    calls += 1;
    const map = { a: { id: "a@g.us", subject: "Alpha", size: 5 }, b: { id: "b@g.us", subject: "Beta", size: 2 } };
    sock.ev.emit("groups.update", Object.values(map)); // Baileys does this on every fetch
    return map;
  };
  sock.ev.emit("group-participants.update", {});
  for (let i = 0; i < 5; i += 1) {
    t.mock.timers.tick(5000);
    await tick();
  }
  assert.equal(calls, 1);
  sock.ev.emit("groups.update", [{ id: "a@g.us", subject: "Zeta" }, { id: "zz@g.us", subject: "Other" }]);
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(calls, 1);
  assert.deepEqual(conn.snapshot().groups.map((g) => g.name), ["Beta", "Zeta"]);
  assert.deepEqual(seen.at(-1), ["Beta", "Zeta"]);
});

test("a failed group load is retried and the error clears", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { conn, socks, pair } = setup();
  await pair();
  const sock = socks.at(-1);
  const ok = sock.groupFetchAllParticipating;
  let calls = 0;
  sock.groupFetchAllParticipating = async () => {
    calls += 1;
    if (calls < 3) throw new Error("rate-overlimit");
    return ok();
  };
  sock.ev.emit("group-participants.update", {});
  t.mock.timers.tick(3000);
  await tick();
  assert.ok(conn.snapshot().groupsError);
  assert.equal(conn.snapshot().groups.length, 2);
  for (let i = 0; i < 4; i += 1) {
    t.mock.timers.tick(300000);
    await tick();
  }
  assert.equal(calls, 3);
  assert.equal(conn.snapshot().groupsError, null);
});

test("group retries stop after repeated failures and on disconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { conn, socks, emit, pair } = setup();
  await pair();
  let calls = 0;
  socks.at(-1).groupFetchAllParticipating = async () => {
    calls += 1;
    throw new Error("down");
  };
  socks.at(-1).ev.emit("group-participants.update", {});
  for (let i = 0; i < 20; i += 1) {
    t.mock.timers.tick(600000);
    await tick();
  }
  assert.ok(calls > 1 && calls <= 8, `calls: ${calls}`);
  assert.match(conn.snapshot().groupsError, /Try refreshing/);
  const settled = calls;
  socks.at(-1).ev.emit("group-participants.update", {});
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(calls, settled);
  await emit({ connection: "open" });
  const before = calls;
  await emit(closed(428, "transport"));
  t.mock.timers.tick(600000);
  await tick();
  assert.equal(calls, before);
  await conn.stop();
});
