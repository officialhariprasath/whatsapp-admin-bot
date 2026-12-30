/**
 * Bridge from BillMaster to the separate message-monitor service.
 * Only the admin of one organization may use the single monitoring number.
 */
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const MONITOR_DIR = path.join(__dirname, "message-monitor");
const ROUTES = [
  ["get", "/status"],
  ["post", "/connect"],
  ["post", "/pair"],
  ["post", "/cancel"],
  ["post", "/logout"],
  ["post", "/groups/refresh"],
];

function createMonitorBridge({ env = process.env, dir = MONITOR_DIR, fetchImpl = fetch, launch } = {}) {
  const port = Number(env.MONITOR_PORT) || 3105;
  const base = env.MONITOR_URL || `http://127.0.0.1:${port}`;
  const orgId = Number(env.MONITOR_ORG_ID) || 1;
  const dataDir = path.join(dir, "session");
  const installed = fs.existsSync(path.join(dir, "node_modules", "baileys"));
  const canLaunch = !env.MONITOR_URL && installed && env.MONITOR_AUTOSTART !== "0" && env.WHATSAPP_STUB !== "1";
  let launching = null;

  function token() {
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

  function spawnMonitor() {
    fs.mkdirSync(dataDir, { recursive: true });
    const out = fs.openSync(path.join(dataDir, "monitor.log"), "a");
    // Detached so the WhatsApp link survives BillMaster restarts. BillMaster secrets are not passed on.
    const childEnv = { MONITOR_PORT: String(port) };
    for (const k of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "MONITOR_TOKEN", "MONITOR_SESSION_KEY"]) {
      if (env[k]) childEnv[k] = env[k];
    }
    const child = spawn(process.execPath, [path.join(dir, "src", "index.js")], {
      cwd: dir,
      env: childEnv,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", out, out],
    });
    child.on("error", (err) => console.error("Message monitor launch:", err.message));
    child.unref();
    fs.closeSync(out);
  }

  function ensureRunning() {
    if (!canLaunch && !launch) return Promise.resolve(false);
    if (!launching) {
      launching = (async () => {
        (launch || spawnMonitor)();
        for (let i = 0; i < 40; i += 1) {
          await new Promise((r) => setTimeout(r, 250));
          try {
            await call("get", "/status");
            return true;
          } catch (err) {
            if (err.upstream) return false;
          }
        }
        return false;
      })().finally(() => {
        launching = null;
      });
    }
    return launching;
  }

  async function request(method, route, payload) {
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
          res.status(503).json({ code: "MONITOR_OFFLINE", error: "The monitoring service is not running." });
        }
      });
    }
  }

  /** Brings a previously used monitor back up after a reboot. */
  function resume() {
    if (canLaunch && fs.existsSync(path.join(dataDir, "auth.db"))) {
      request("get", "/status").catch((err) => console.error("Message monitor resume:", err.message));
    }
  }

  return { mount, resume, request };
}

module.exports = { createMonitorBridge };
