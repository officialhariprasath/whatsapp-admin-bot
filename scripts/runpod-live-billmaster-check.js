/**
 * Live BillMaster -> RunPod path on an isolated local org.
 * Never prints the process key.
 */
const { spawn } = require("child_process");
const path = require("path");
const db = require("../db");
const { hashPassword } = require("../auth");

const ROOT = path.join(__dirname, "..");
const PORT = 3131;
const BASE = `http://127.0.0.1:${PORT}`;

async function waitFor(fn, timeoutMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Timed out");
}

async function startServer() {
  const child = spawn(process.execPath, ["index.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      WHATSAPP_STUB: "1",
      RUNPOD_AUTO_PROCESS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d.toString(); });
  child.stderr.on("data", (d) => { output += d.toString(); });
  const started = Date.now();
  while (Date.now() - started < 20000) {
    if (child.exitCode != null) throw new Error(output || "server exited");
    try {
      const ping = await fetch(`${BASE}/api/test/whatsapp-outbox`);
      if (ping.status === 200) return child;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill();
  throw new Error("server did not start");
}

async function api(url, options = {}) {
  const res = await fetch(BASE + url, options);
  const ct = res.headers.get("content-type") || "";
  const body = ct.includes("application/json") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { res, body };
}

(async () => {
  const stamp = Date.now();
  await db.initTables();
  const org = await db.createOrganization({ name: `RunpodLive_${stamp}`, slug: `runpod-live-${stamp}` });
  const adminName = `rplive_${stamp}`;
  await db.createTenantAdmin(org.id, adminName, "", hashPassword("rplive-pass-12"));
  const child = await startServer();
  let group;
  try {
    const login = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: adminName, password: "rplive-pass-12" }),
    });
    if (login.res.status !== 200) throw new Error("login failed");
    const token = login.body.token;
    const phone = `9195${String(stamp).slice(-6)}`;
    const agent = await api("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": token },
      body: JSON.stringify({ username: `rpliveagt_${stamp}`, phone, password: "rplive-pass-12" }),
    });
    group = `RPL${String(stamp).slice(-5)}`;
    const created = await api("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": token },
      body: JSON.stringify({ code: group, times: ["8PM"], managerIds: [], agentIds: [agent.body.agent.id] }),
    });
    if (created.res.status !== 200) throw new Error(created.body.error || "group create failed");

    async function webhook(message) {
      await fetch(`${BASE}/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entry: [{ changes: [{ value: { messages: [message] } }] }] }),
      });
      await fetch(`${BASE}/api/test/webhook-drain`, { method: "POST" });
    }

    await webhook({ from: phone, type: "text", text: { body: "start" } });
    await webhook({ from: phone, type: "interactive", interactive: { list_reply: { id: `GROUP_${group}` } } });
    await webhook({ from: phone, type: "interactive", interactive: { list_reply: { id: "TIME_8PM" } } });
    await webhook({ from: phone, type: "text", text: { body: "BC 04" } });
    await webhook({ from: phone, type: "text", text: { body: "A 12" } });
    await webhook({ from: phone, type: "text", text: { body: "/end" } });

    const { rows } = await db.pool.query(
      "SELECT id FROM sessions WHERE group_code = $1 ORDER BY id DESC LIMIT 1",
      [group]
    );
    const sid = rows[0].id;
    const session = await waitFor(async () => {
      const row = await db.getSessionById(sid);
      if (row?.ai_status === "failed") throw new Error(row.ai_error || "AI failed");
      return row?.model_excel_path ? row : null;
    });

    const download = await api(`/api/download/${sid}`, { headers: { "x-auth-token": token } });
    const validation = await api(`/api/sessions/${sid}/validation`, { headers: { "x-auth-token": token } });
    console.log(JSON.stringify({
      sessionId: sid,
      status: session.status,
      ai_status: session.ai_status,
      hasExcel: Boolean(session.excel_path),
      hasModel: Boolean(session.model_excel_path),
      download: download.res.status,
      validation: validation.res.status,
      totalSi: session.total_si,
    }));
  } finally {
    child.kill();
    if (group) {
      try { await db.deleteGroup(group); } catch {}
    }
    try { await db.deleteOrganization(org.id); } catch {}
    await db.pool.end();
  }
})().catch((err) => {
  console.error(err.message || String(err));
  process.exit(1);
});
