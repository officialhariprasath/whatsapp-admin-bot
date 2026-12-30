const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createMonitorBridge } = require("../monitor-bridge");
const fs = require("fs");
const path = require("path");
const { monitorSessionKey } = require("../monitor-store");
const ui = require("../public/monitor-ui");

const refused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

async function serve(bridge, t) {
  const app = express();
  app.use(express.json());
  bridge.mount(app, (req, _res, next) => {
    req.user = { role: "admin", orgId: Number(req.headers["x-org"] || 1) };
    next();
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (route, opts = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/monitor${route}`, opts);
}

test("bridge proxies only for the enabled organization", async (t) => {
  const seen = [];
  const bridge = createMonitorBridge({
    env: { MONITOR_URL: "http://monitor", MONITOR_TOKEN: "tok" },
    fetchImpl: async (url, o) => {
      seen.push([url, o.method, o.headers["x-monitor-token"]]);
      return Response.json({ status: "connecting" });
    },
  });
  const call = await serve(bridge, t);
  assert.equal((await call("/status")).status, 401);
  assert.equal((await call("/status", { headers: { "x-auth-token": "a", "x-org": "2" } })).status, 403);
  const res = await call("/connect", { method: "POST", headers: { "x-auth-token": "a" } });
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { status: "connecting" });
  assert.deepEqual(seen, [["http://monitor/connect", "POST", "tok"]]);
});

test("bridge starts the monitor once and reports when it is down", async (t) => {
  let up = false;
  let launches = 0;
  const fetchImpl = async () => {
    if (!up) throw refused();
    return Response.json({ status: "disconnected" });
  };
  const down = await serve(createMonitorBridge({ env: { MONITOR_AUTOSTART: "0" }, fetchImpl }), t);
  assert.equal((await down("/status", { headers: { "x-auth-token": "a" } })).status, 503);
  const bridge = createMonitorBridge({ env: {}, fetchImpl, launch: () => ((launches += 1), (up = true)) });
  await Promise.all([bridge.request("get", "/status"), bridge.request("get", "/status")]);
  assert.equal(launches, 1);
});

test("bridge forwards only the phone number and passes on pairing errors", async (t) => {
  const bodies = [];
  const bridge = createMonitorBridge({
    env: { MONITOR_URL: "http://monitor", MONITOR_TOKEN: "tok" },
    fetchImpl: async (_url, o) => {
      bodies.push(JSON.parse(o.body));
      return Response.json({ error: "Wait a moment" }, { status: 429 });
    },
  });
  const call = await serve(bridge, t);
  const res = await call("/pair", {
    method: "POST",
    headers: { "x-auth-token": "a", "content-type": "application/json" },
    body: JSON.stringify({ phone: "919000000000", extra: 1 }),
  });
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error, "Wait a moment");
  assert.deepEqual(bodies, [{ phone: "919000000000" }]);
});

test("bridge explains why the monitor cannot start", async (t) => {
  const fetchImpl = async () => {
    throw refused();
  };
  const reason = async (opts) => {
    const call = await serve(createMonitorBridge({ env: {}, fetchImpl, ...opts }), t);
    return (await (await call("/status", { headers: { "x-auth-token": "a" } })).json()).error;
  };
  assert.match(await reason({ dir: path.join(__dirname, "missing"), nodeVersion: "24.0.0" }), /not installed/);
  assert.match(await reason({ nodeVersion: "20.11.0" }), /Node\.js 22\.13/);
});

test("npm install also installs the monitor", () => {
  const pkg = require("../package.json");
  assert.match(pkg.scripts.postinstall, /install-monitor\.js/);
  assert.ok(fs.existsSync(path.join(__dirname, "..", "scripts", "install-monitor.js")));
});

test("session key is stable and 32 bytes", () => {
  const a = monitorSessionKey({ DATABASE_URL: "postgres://a" });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, monitorSessionKey({ DATABASE_URL: "postgres://a" }));
  assert.notEqual(a, monitorSessionKey({ DATABASE_URL: "postgres://b" }));
  assert.equal(monitorSessionKey({ MONITOR_SESSION_KEY: "ab".repeat(32) }), "ab".repeat(32));
  assert.match(monitorSessionKey({ MONITOR_SESSION_KEY: "any passphrase" }), /^[0-9a-f]{64}$/);
});

test("top bar button is compact once connected", () => {
  assert.deepEqual([ui.topbar({ status: "disconnected" }).compact, ui.topbar({ status: "disconnected" }).label], [false, "Connect WhatsApp"]);
  const on = ui.topbar({ status: "connected", account: { phone: "+911" } });
  assert.equal(on.compact, true);
  assert.match(on.label, /\+911/);
  assert.equal(ui.topbar({ status: "pairing" }).compact, false);
});

test("pairing code helpers", () => {
  assert.equal(ui.normalizePhone(" +91 (90000) 00000 "), "919000000000");
  assert.equal(ui.normalizePhone("12345"), null);
  assert.equal(ui.joinPhone("+91", "98765 43210"), "919876543210");
  assert.equal(ui.joinPhone("+91", "09876543210"), "919876543210");
  assert.equal(ui.joinPhone("+91", "919876543210"), "919876543210");
  assert.equal(ui.joinPhone("+91", "+44 7700 900123"), "447700900123");
  assert.equal(ui.joinPhone("+91", "98765"), null);
  assert.equal(ui.joinPhone("", "9876543210"), null);
  assert.deepEqual(ui.describe({ status: "disconnected", account: { phone: "+911" } }).actions, ["connect", "logout"]);
  assert.deepEqual(ui.describe({ status: "linking", account: { phone: "+911" } }).actions, ["logout"]);
  assert.equal(ui.formatCode("ABCD1234"), "ABCD-1234");
  assert.deepEqual(ui.describe({ status: "pairing", pairingPhone: "+911" }).actions, ["cancel"]);
  assert.ok(ui.pollDelay({ status: "pairing" }) <= 2000);
});

test("monitor page offers the right action per state", () => {
  assert.deepEqual(ui.describe({ status: "disconnected" }).actions, ["connect"]);
  assert.deepEqual(ui.describe({ status: "qr" }).actions, ["cancel"]);
  assert.deepEqual(ui.describe({ status: "offline" }).actions, ["retry"]);
  assert.equal(ui.describe({ status: "offline", error: "Not installed" }).text, "Not installed");
  const connected = ui.describe({ status: "connected", account: { phone: "+911" } });
  assert.deepEqual(connected.actions, ["logout"]);
  assert.match(connected.text, /\+911/);
  assert.ok(ui.pollDelay({ status: "qr" }) < ui.pollDelay({ status: "disconnected" }));
  assert.equal(ui.pollDelay({ status: "unavailable" }), 0);
});
