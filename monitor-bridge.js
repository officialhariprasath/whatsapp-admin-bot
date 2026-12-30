/**
 * Bridge from BillMaster to the separate message-monitor service.
 * Only the admin of one organization may use the single monitoring number.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { createMonitorStore, monitorSessionKey } = require("./monitor-store");
const { createMonitorAudit } = require("./monitor-audit");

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_BACKLOG = 50000;

/** Writes what the monitor process reports into the audit tables, in order, retrying while the database is down. */
function createAuditWriter(audit, { retryMs = 1000, batchSize = 200, owns = async () => true } = {}) {
  const backlog = [];
  let running = null;

  async function persist(fn) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        // Bad data, missing tables or refused statements will not succeed on retry.
        if (/^(2[23]|42|54|P0)/.test(err.code || "")) throw err;
        if (attempt % 10 === 0) console.error("Message monitor audit:", err.message);
        await sleep(Math.min(retryMs * 2 ** Math.min(attempt, 5), 30000));
      }
    }
  }

  async function write(events) {
    try {
      await persist(() => audit.ingest(events));
    } catch (err) {
      if (!/^2[23]/.test(err.code || "")) return console.error(`Message monitor dropped ${events.length} events:`, err.message);
      if (events.length === 1) return console.error("Message monitor dropped an event:", err.message);
      for (const e of events) await write([e]);
    }
  }

  async function pump() {
    while (backlog.length) {
      const job = backlog.shift();
      if (job.events) {
        const events = [...job.events];
        while (backlog[0]?.events && events.length < batchSize) events.push(...backlog.shift().events);
        await write(events);
      } else {
        await persist(job.run).catch((err) => console.error("Message monitor audit:", err.message));
      }
    }
    running = null;
  }

  function push(job) {
    if (backlog.length >= MAX_BACKLOG) return console.error("Message monitor backlog is full; dropping an event.");
    backlog.push(job);
    running ||= Promise.resolve().then(pump);
  }

  const idle = async () => {
    while (running) await running;
  };
  // An outgoing server must not mark the incoming server's connection as down.
  const link = (state, reason, at = Date.now()) => push({ run: async () => (await owns()) && audit.link(state, reason, at) });

  return {
    idle,
    link,
    handle(msg, reply) {
      if (msg?.type === "events" && Array.isArray(msg.events)) push({ events: msg.events });
      else if (msg?.type === "groups") push({ run: () => audit.syncGroups(msg.groups) });
      else if (msg?.type === "link") link(msg.state, msg.reason, msg.at);
      else if (msg?.type === "lookup") {
        // The monitor caches what it captured itself, so a backlog need not hold this up for long.
        Promise.race([idle(), sleep(1000)])
          .then(() => audit.lookup(msg.groupId, msg.waId))
          .then(
            (parent) => reply({ type: "found", id: msg.id, parent }),
            () => reply({ type: "found", id: msg.id, failed: true })
          );
      }
    },
  };
}

function createMonitorBridge({ env = process.env, dir = MONITOR_DIR, fetchImpl = fetch, launch, pool, store, audit: givenAudit, nodeVersion = process.versions.node, beatMs = 30000, restartMs = 5000, standbyMs = 30000 } = {}) {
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
  const audit = givenAudit || (pool && canLaunch ? createMonitorAudit(pool) : null);
  const writer = audit ? createAuditWriter(audit, db ? { owns: () => db.isOwner() } : {}) : null;
  const attached = Boolean(db || writer);
  let booted = false;
  let restarts = 0;
  let restartTimer = null;
  let stopping = false;
  let pulse = null;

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
    if (!db?.reclaim) return;
    // If that instance goes away, for example after a cancelled deploy, take the monitor back.
    const standby = setInterval(async () => {
      if (stopping) return clearInterval(standby);
      if (child || !(await db.reclaim().catch(() => false))) return;
      clearInterval(standby);
      retired = false;
      booted = false;
      restarts = 0;
      console.log("Message monitor: taking over again.");
      resume();
    }, standbyMs);
    standby.unref();
  }

  const hasSession = async () => (db ? db.hasSession() : fs.existsSync(path.join(dataDir, "auth.db")));

  function scheduleRestart() {
    clearTimeout(restartTimer);
    const delay = Math.min(restartMs * 2 ** Math.min(restarts, 6), 300000);
    restarts += 1;
    restartTimer = setTimeout(async () => {
      if (retired || stopping || child) return;
      try {
        if ((await hasSession()) && !(await ensureRunning())) scheduleRestart();
      } catch {
        scheduleRestart();
      }
    }, delay);
    restartTimer.unref();
  }

  async function spawnHosted() {
    if (child) return;
    if (db && !(await db.isOwner())) return retire();
    const rows = db ? await db.load() : null;
    if (writer && !booted) {
      booted = true;
      writer.link("boot");
    }
    lastOutput = "";
    const startedAt = Date.now();
    const mode = db ? { MONITOR_STORE: "ipc", MONITOR_TOKEN: hostedToken, MONITOR_SESSION_KEY: monitorSessionKey(env) } : {};
    const proc = spawn(process.execPath, [path.join(dir, "src", "index.js")], {
      cwd: dir,
      env: { ...childEnv(), ...mode, ...(writer ? { MONITOR_CAPTURE: "ipc" } : {}) },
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
      if (msg?.type !== "save") {
        if (retired && msg?.type === "link") return;
        writer?.handle(msg, (reply) => proc.connected && proc.send(reply));
        return;
      }
      if (!db) return;
      db.save(msg.batch).then(
        (ok) => ok || retire(),
        (err) => {
          // Memory and database have diverged; restart from what was saved.
          console.error("Message monitor save:", err.message);
          proc.kill();
        }
      );
    });
    const watch = db ? setInterval(() => db.isOwner().then((ok) => ok || retire(), () => {}), 10000) : null;
    watch?.unref();
    const beat = writer ? setInterval(() => retired || writer.link("beat"), beatMs) : null;
    beat?.unref();
    proc.on("error", (err) => console.error("Message monitor launch:", err.message));
    proc.on("exit", (code) => {
      clearInterval(watch);
      clearInterval(beat);
      if (child === proc) child = null;
      if (code && !retired) console.error(`Message monitor exited (${code})`);
      if (writer && !retired) {
        writer.link("down", "restart", Date.now());
        if (Date.now() - startedAt > 60000) restarts = 0;
        if (!stopping) scheduleRestart();
      }
    });
    if (db) proc.send({ type: "init", rows });
  }

  function ensureRunning() {
    if (retired || (!canLaunch && !launch)) return Promise.resolve(false);
    if (!launching) {
      launching = (async () => {
        await (launch || (attached ? spawnHosted : spawnMonitor))();
        for (let i = 0; i < 80; i += 1) {
          if (retired || (attached && !launch && !child)) return false;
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

  function mountAudit(app, middleware) {
    const route = (method, p, fn) =>
      app[method](`/api/monitor${p}`, ...middleware, guard, async (req, res) => {
        if (!audit) return res.status(503).json({ code: "MONITOR_OFFLINE", error: "Message history is not available on this server." });
        try {
          res.json(await fn(req));
        } catch (err) {
          if (err.userStatus) return res.status(err.userStatus).json({ error: err.message });
          console.error("Message monitor audit:", err.message);
          res.status(500).json({ error: "Could not load message history. Try again." });
        }
      });
    route("get", "/overview", () => audit.overview());
    route("get", "/activity", (req) => audit.activity(req.query));
    route("get", "/activity/:id", (req) => audit.history(req.params.id));
    route("put", "/groups/:id/cutoffs", (req) =>
      req.body?.sessions !== undefined ? audit.setSessions(req.params.id, req.body.sessions) : audit.setCutoffs(req.params.id, req.body?.cutoffs)
    );
  }

  function mount(app, ...middleware) {
    mountAudit(app, middleware);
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
    if (db?.heartbeat && !pulse) {
      pulse = setInterval(() => retired || db.heartbeat().then((ok) => ok || retire(), () => {}), 20000);
      pulse.unref();
    }
    try {
      const known = await hasSession();
      if (writer && !booted && (!db || (await db.isOwner()))) {
        booted = true;
        writer.link("boot");
      }
      if (known) await request("get", "/status");
    } catch (err) {
      console.error("Message monitor resume:", err.message);
      if (writer) scheduleRestart();
    }
  }

  /** Stops the attached monitor and saves what it already captured. */
  async function stop() {
    stopping = true;
    clearTimeout(restartTimer);
    const proc = child;
    if (proc) {
      const gone = new Promise((r) => proc.once("exit", r));
      if (proc.connected) proc.send({ type: "stop" });
      await Promise.race([gone, sleep(6000)]);
    }
    await Promise.race([writer?.idle(), sleep(5000)]);
    await db?.drain?.();
  }

  return { mount, resume, request, stop, active: () => Boolean(child) };
}

module.exports = { createMonitorBridge, createAuditWriter };
