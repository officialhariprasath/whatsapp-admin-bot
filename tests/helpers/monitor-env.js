// Isolated Postgres schema and a scripted monitor process for message monitor tests.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { Pool } = require("pg");
const express = require("express");
const db = require("../../db");
const { createMonitorAudit } = require("../../monitor-audit");
const { createMonitorBridge } = require("../../monitor-bridge");
const { createMonitorStore } = require("../../monitor-store");

async function isolatedPool() {
  const schema = `mon_test_${process.pid}_${Date.now()}`;
  await db.pool.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ ...db.pool.options, password: db.pool.options.password, options: `-c search_path=${schema}`, max: 5 });
  return {
    pool,
    async drop() {
      await pool.end();
      await db.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    },
  };
}

function fakeMonitorDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-monitor-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.mkdirSync(path.join(dir, "node_modules", "baileys"), { recursive: true });
  const target = pathToFileURL(path.join(__dirname, "fake-monitor.mjs")).href;
  fs.writeFileSync(path.join(dir, "src", "index.js"), `import(${JSON.stringify(target)});`);
  return dir;
}

const until = async (fn, what, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function startStack({ pool, port, dir, now }) {
  const audit = createMonitorAudit(pool, now ? { now } : {});
  const store = createMonitorStore(pool);
  const bridge = createMonitorBridge({
    env: { ...process.env, MONITOR_PORT: String(port), MONITOR_URL: "", MONITOR_AUTOSTART: "1", WHATSAPP_STUB: "0", MONITOR_ORG_ID: "1" },
    dir, store, audit, restartMs: 200,
  });
  const app = express();
  app.use(express.json());
  bridge.mount(app, (req, _res, next) => {
    req.user = { role: "admin", orgId: Number(req.headers["x-org"] || 1) };
    next();
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const api = async (route, { method = "GET", body, headers = {} } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/monitor${route}`, {
      method,
      headers: { "x-auth-token": "t", "content-type": "application/json", ...headers },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, ...(await res.json()) };
  };
  const drive = async (cmd) => (await fetch(`http://127.0.0.1:${port + 1}/`, { method: "POST", body: JSON.stringify(cmd) })).json();
  try {
    await bridge.request("get", "/status");
    await until(async () => (await api("/overview")).groups?.length >= 2, "groups");
  } catch (err) {
    await bridge.stop();
    server.closeAllConnections();
    server.close();
    throw err;
  }
  return {
    audit, bridge, api, drive,
    async stop() {
      await bridge.stop();
      server.closeAllConnections();
      server.close();
    },
  };
}

module.exports = { isolatedPool, fakeMonitorDir, startStack, until };
