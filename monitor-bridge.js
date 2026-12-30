/**
 * Bridge from BillMaster to the separate message-monitor service.
 * Only the admin of one organization may use the single monitoring number.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { createMonitorStore, monitorSessionKey } = require("./monitor-store");

const MONITOR_DIR = path.join(__dirname, "message-monitor");
const ROUTES = [
  ["get", "/status"],
  ["post", "/connect"],
  ["post", "/pair"],
  ["post", "/cancel"],
  ["post", "/logout"],
  ["post", "/groups/refresh"],
];
const OFFLINE = "Could not reach the monitoring service.";

// Local storage uses node:sqlite; database storage only needs what Baileys needs.
function nodeSupported(version, useDb) {
  const [major, minor] = version.split(".").map(Number);
  if (useDb) return major >= 20;
  return major > 22 || (major === 22 && minor >= 13);
}

function createMonitorBridge({ env = process.env, dir = MONITOR_DIR, fetchImpl = fetch, launch, pool, store, nodeVersion = process.versions.node } = {}) {
  const port = Number(env.MONITOR_PORT) || 3105;
  const base = env.MONITOR_URL || `http://127.0.0.1:${port}`;
  const orgId = Number(env.MONITOR_ORG_ID) || 1;
  const dataDir = path.join(dir, "session");
  const installed = fs.existsSync(path.join(dir, "node_modules", "baileys"));
  const enabled = !env.MONITOR_URL && env.MONITOR_AUTOSTART !== "0" && env.WHATSAPP_STUB !== "1";
  // Render wipes local disk on every restart, so the session lives in Postgres there.
  const useDb = Boolean(store) || (Boolean(pool) && (env.MONITOR_STORE ? env.MONITOR_STORE === "postgres" : Boolean(env.RENDER)));
  const supported = nodeSupported(nodeVersion, useDb);
  const canLaunch = enabled && installed && supported;
  const db = store || (useDb && canLaunch ? createMonitorStore(pool) : null);
  const hostedToken = db ? crypto.randomBytes(32).toString("hex") : null;
  let launching = null;
  let child = null;
  let retired = false;
  let lastOutput = "";

  function offlineReason() {
    if (retired) return "The server is restarting. Try again in a minute.";
    if (!enabled || launch) return OFFLINE;
    if (!supported) return `Message Monitor needs Node.js ${useDb ? "20" : "22.13"} or newer. This server runs ${nodeVersion}.`;
    if (!installed) return "Message Monitor is not installed on this server. Redeploy the app to install it.";
    return "The monitoring service could not start. Check the server logs.";
  }

  function token() {
    if (hostedToken) return hostedToken;
    if (env.MONITOR_TOKEN) return env.MONITOR_TOKEN;
    try {
      return fs.readFileSync(path.join(dataDir, "bridge.key"), "utf8").trim();
    } catch {
      return "";
    }
  }

  async function call(method, route, payload) {
    const res = await fetchImpl(base + route, {
      method: method.toUpperCase(),
      headers: payload ? { "x-monitor-token": token(), "content-type": "application/json" } : { "x-monitor-token": token() },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(route === "/status" ? 5000 : 70000),
    });
    const body = await res.json().catch(() => null);
    if ([400, 409, 429].includes(res.status) && body?.error) {
      throw Object.assign(new Error(body.error), { upstream: true, userStatus: res.status });
    }
    if (res.status === 503 && !body) throw Object.assign(new Error("starting"), { starting: true });
    if (!res.ok || !body) throw Object.assign(new Error(`monitor responded ${res.status}`), { upstream: true });
    return body;
  }

  function childEnv() {
    // BillMaster secrets are not passed on.
    const out = { MONITOR_PORT: String(port) };
    for (const k of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "MONITOR_TOKEN", "MONITOR_SESSION_KEY", "MONITOR_LOG_LEVEL"]) {
      if (env[k]) out[k] = env[k];
    }
    return out;
  }

  function spawnMonitor() {
    fs.mkdirSync(dataDir, { recursive: true });
    const out = fs.openSync(path.join(dataDir, "monitor.log"), "a");
    // Detached so the WhatsApp link survives BillMaster restarts.
    const proc = spawn(process.execPath, [path.join(dir, "src", "index.js")], {
      cwd: dir,
      env: childEnv(),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", out, out],
    });
    proc.on("error", (err) => console.error("Message monitor launch:", err.message));
    proc.unref();
    fs.closeSync(out);
  }

  function retire() {
    if (retired) return;
    retired = true;
    console.log("Message monitor: another server instance took over.");
    if (child?.connected) child.send({ type: "stop" });
  }

  async function spawnHosted() {
    if (child) return;
    if (!(await db.isOwner())) return retire();
    const rows = await db.load();
    lastOutput = "";
    const proc = spawn(process.execPath, [path.join(dir, "src", "index.js")], {
      cwd: dir,
      env: { ...childEnv(), MONITOR_STORE: "ipc", MONITOR_TOKEN: hostedToken, MONITOR_SESSION_KEY: monitorSessionKey(env) },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child = proc;
    const forward = (chunk) => {
      lastOutput = (lastOutput + chunk).slice(-2000);
      process.stdout.write(chunk);
    };
    proc.stdout.on("data", forward);
    proc.stderr.on("data", forward);
    proc.on("message", (msg) => {
      if (msg?.type !== "save") return;
      db.save(msg.batch).then(
        (ok) => ok || retire(),
        (err) => {
          // Memory and database have diverged; restart from what was saved.
          console.error("Message monitor save:", err.message);
          proc.kill();
        }
      );
    });
    const watch = setInterval(() => db.isOwner().then((ok) => ok || retire(), () => {}), 10000);
    watch.unref();
    proc.on("error", (err) => console.error("Message monitor launch:", err.message));
    proc.on("exit", (code) => {
      clearInterval(watch);
      if (child === proc) child = null;
      if (code && !retired) console.error(`Message monitor exited (${code})`);
    });
    proc.send({ type: "init", rows });
  }

  function ensureRunning() {
    if (retired || (!canLaunch && !launch)) return Promise.resolve(false);
    if (!launching) {
      launching = (async () => {
        await (launch || (db ? spawnHosted : spawnMonitor))();
        for (let i = 0; i < 80; i += 1) {
          if (retired || (db && !launch && !child)) return false;
          await new Promise((r) => setTimeout(r, 250));
          try {
            await call("get", "/status");
            return true;
          } catch (err) {
            if (err.upstream) return false;
          }
        }
        if (lastOutput) console.error("Message monitor did not start in time.");
        return false;
      })().finally(() => {
        launching = null;
      });
    }
    return launching;
  }

  async function request(method, route, payload) {
    if (retired) throw new Error("retired");
    try {
      return await call(method, route, payload);
    } catch (err) {
      const down = err.starting || err.cause?.code === "ECONNREFUSED";
      if (!down || !(await ensureRunning())) throw err;
      return call(method, route, payload);
    }
  }

  function guard(req, res, next) {
    res.setHeader("Cache-Control", "no-store");
    if (!req.headers["x-auth-token"]) return res.status(401).json({ error: "Unauthorized" });
    if (Number(req.user?.orgId) !== orgId) {
      return res.status(403).json({ code: "MONITOR_UNAVAILABLE", error: "Message Monitor is not enabled for this organization." });
    }
    next();
  }

  function mount(app, ...middleware) {
    for (const [method, route] of ROUTES) {
      app[method](`/api/monitor${route}`, ...middleware, guard, async (req, res) => {
        try {
          const phone = req.body?.phone;
          const payload = route === "/pair" ? { phone: typeof phone === "string" ? phone.slice(0, 40) : "" } : undefined;
          res.json(await request(method, route, payload));
        } catch (err) {
          if (err.userStatus) return res.status(err.userStatus).json({ error: err.message });
          console.error("Message monitor:", err.cause?.code || err.message);
          res.status(503).json({ code: "MONITOR_OFFLINE", error: offlineReason() });
        }
      });
    }
  }

  /** Brings a previously used monitor back up after a reboot. */
  async function resume() {
    if (!canLaunch) return;
    try {
      if (db ? await db.hasSession() : fs.existsSync(path.join(dataDir, "auth.db"))) await request("get", "/status");
    } catch (err) {
      console.error("Message monitor resume:", err.message);
    }
  }

  return { mount, resume, request };
}

module.exports = { createMonitorBridge };
