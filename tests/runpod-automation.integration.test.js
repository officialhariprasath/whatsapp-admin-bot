const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const XLSX = require("xlsx");

const db = require("../db");
const { startRunpodStub } = require("./helpers/runpod-stub");

const ROOT = path.join(__dirname, "..");
const TEMPLATE_PATH = path.join(ROOT, "template_excel", "lottery_output.xlsm");
const PORT = Number(process.env.RUNPOD_TEST_PORT || 3127);
const BASE = `http://127.0.0.1:${PORT}`;

function makeBillBuffer({ rawRows = [[1, "BC 04", "Na", "BC", "04", 12, 2]] } = {}) {
  const wb = XLSX.readFile(TEMPLATE_PATH, { bookVBA: true });
  const aoa = [["SI.NO", "Input", "Confidence", "board", "no", "price", "set"], ...rawRows];
  wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet(aoa);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
}

async function api(urlPath, options = {}) {
  const res = await fetch(BASE + urlPath, options);
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return { res, body: await res.json() };
  const buffer = Buffer.from(await res.arrayBuffer());
  return { res, body: buffer.toString("utf8"), buffer };
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 50 } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for condition: ${JSON.stringify(last)}`);
}

async function startServer(env) {
  const child = spawn(process.execPath, ["index.js"], {
    cwd: ROOT,
    env: { ...process.env, ...env, PORT: String(PORT), WHATSAPP_STUB: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d.toString(); });
  child.stderr.on("data", (d) => { output += d.toString(); });
  const started = Date.now();
  while (Date.now() - started < 15000) {
    if (child.exitCode != null) throw new Error(`Server exited early:\n${output}`);
    try {
      const ping = await fetch(BASE + "/api/test/whatsapp-outbox");
      if (ping.status === 200) return { child, output: () => output };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`Server did not start:\n${output}`);
}

describe("RunPod automation end-to-end", () => {
  const stamp = Date.now();
  const group = `RPA${String(stamp).slice(-5)}`;
  const phone = `9198${String(stamp).slice(-6)}`;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

  let stub;
  let server;
  let adminToken;
  let agentId;

  async function login() {
    const { res, body } = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: "admin", password: "admin123" }),
    });
    assert.equal(res.status, 200);
    return body.token;
  }

  async function webhook(message) {
    await fetch(BASE + "/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: [{ changes: [{ value: { messages: [message] } }] }] }),
    });
    await fetch(BASE + "/api/test/webhook-drain", { method: "POST" });
  }

  async function uploadModel(sessionId, filename) {
    const fd = new FormData();
    fd.append("file", new Blob([makeBillBuffer()]), filename);
    return api(`/api/sessions/${sessionId}/model-excel?force=1`, {
      method: "POST",
      headers: { "x-auth-token": adminToken },
      body: fd,
    });
  }

  async function sessionRow(id) {
    return db.getSessionById(id);
  }

  before(async () => {
    stub = await startRunpodStub();
    stub.state.resultBuffer = makeBillBuffer();
    server = await startServer({
      RUNPOD_AUTO_PROCESS: "1",
      RUNPOD_API_URL: stub.url,
      RUNPOD_PROCESS_KEY: stub.state.apiKey,
      RUNPOD_POLL_INTERVAL_MS: "30",
      RUNPOD_POLL_TIMEOUT_MS: "4000",
    });
    await db.initTables();
    adminToken = await login();

    const agentRes = await api("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ username: `rpa_${stamp}`, phone, password: "rpa-pass-12" }),
    });
    assert.equal(agentRes.res.status, 200);
    agentId = agentRes.body.agent.id;

    const groupRes = await api("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ code: group, times: ["1PM", "3PM", "6PM", "8PM"], managerIds: [], agentIds: [agentId] }),
    });
    assert.equal(groupRes.res.status, 200);
  });

  after(async () => {
    if (server?.child) server.child.kill();
    if (stub) await stub.close();
    try {
      await api(`/api/groups/${group}`, { method: "DELETE", headers: { "x-auth-token": adminToken } });
    } catch {}
    try { await db.deleteGroup(group); } catch {}
    if (agentId) {
      try { await api(`/api/agents/${agentId}`, { method: "DELETE", headers: { "x-auth-token": adminToken } }); } catch {}
    }
    try { await db.pool.end(); } catch {}
  });

  async function postWebhook(message) {
    await fetch(BASE + "/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: [{ changes: [{ value: { messages: [message] } }] }] }),
    });
  }

  async function runSlot(slot, text = "BC 04", { drain = true } = {}) {
    await webhook({ from: phone, type: "text", text: { body: "start" } });
    await webhook({ from: phone, type: "interactive", interactive: { list_reply: { id: `GROUP_${group}` } } });
    await webhook({ from: phone, type: "interactive", interactive: { list_reply: { id: `TIME_${slot}` } } });
    await webhook({ from: phone, type: "text", text: { body: text } });
    if (drain) {
      await webhook({ from: phone, type: "text", text: { body: "/end" } });
    } else {
      await postWebhook({ from: phone, type: "text", text: { body: "/end" } });
    }
    const session = await waitFor(async () => {
      const { rows } = await db.pool.query(
        "SELECT id, status FROM sessions WHERE group_code = $1 AND slot = $2 ORDER BY id DESC LIMIT 1",
        [group, slot]
      );
      if (!rows[0]) return null;
      if (!drain) return rows[0];
      return rows[0];
    });
    return session.id;
  }

  it("auto-processes after /end, keeps Bot Excel download, and opens validation data", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 40;
    stub.state.resultBuffer = makeBillBuffer();
    const sid = await runSlot("1PM");
    const session = await waitFor(async () => {
      const row = await sessionRow(sid);
      return row?.model_excel_path ? row : null;
    });
    assert.equal(session.status, "excel_ready");
    assert.equal(session.ai_status, "done");
    assert.ok(fs.existsSync(session.excel_path));
    assert.ok(fs.existsSync(session.model_excel_path));

    const dl = await api(`/api/download/${sid}`, { headers: { "x-auth-token": adminToken } });
    assert.equal(dl.res.status, 200);
    assert.ok(dl.buffer.length > 20);

    const validation = await api(`/api/sessions/${sid}/validation`, { headers: { "x-auth-token": adminToken } });
    assert.equal(validation.res.status, 200);
    assert.ok(Array.isArray(validation.body.items));
    assert.ok(validation.body.items.length >= 1);
  });

  it("leaves Excel ready and still allows manual upload when RunPod is down", async () => {
    stub.state.mode = "down";
    const sid = await runSlot("3PM");
    const session = await waitFor(async () => {
      const row = await sessionRow(sid);
      return row?.ai_status === "failed" ? row : row?.status === "excel_ready" && !row.model_excel_path ? row : null;
    });
    assert.equal(session.status, "excel_ready");
    assert.equal(Boolean(session.model_excel_path), false);
    const dl = await api(`/api/download/${sid}`, { headers: { "x-auth-token": adminToken } });
    assert.equal(dl.res.status, 200);

    const up = await uploadModel(sid, `${sid}_${group}_${date}_3PM_BILL.xlsm`);
    assert.equal(up.res.status, 200, up.body.error || "manual upload should work after GPU failure");
    const after = await sessionRow(sid);
    assert.ok(after.model_excel_path);
  });

  it("does not overwrite a manual upload if the GPU result arrives later", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 1500;
    stub.state.resultBuffer = makeBillBuffer({ rawRows: [[1, "GPU RESULT", "Na", "BC", "04", 12, 2]] });
    const sid = await runSlot("6PM", "BC 04", { drain: false });
    const before = await waitFor(async () => {
      const row = await sessionRow(sid);
      return row?.status === "excel_ready" ? row : null;
    });
    assert.equal(Boolean(before.model_excel_path), false);
    const up = await uploadModel(sid, `${sid}_${group}_${date}_6PM_BILL.xlsm`);
    assert.equal(up.res.status, 200);
    const manualPath = (await sessionRow(sid)).model_excel_path;
    await fetch(BASE + "/api/test/webhook-drain", { method: "POST" });
    const after = await sessionRow(sid);
    assert.equal(after.model_excel_path, manualPath);
    const items = await db.getSessionSiItems(sid);
    assert.equal(String(items[0].input_text || "").includes("GPU RESULT"), false);
  });

  it("can retry AI processing after a failed job", async () => {
    stub.state.mode = "fail";
    stub.state.delayMs = 10;
    const sid = await runSlot("8PM");
    await waitFor(async () => (await sessionRow(sid))?.ai_status === "failed");
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.resultBuffer = makeBillBuffer();
    const retry = await api(`/api/sessions/${sid}/ai-process`, {
      method: "POST",
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(retry.res.status, 200);
    await fetch(BASE + "/api/test/webhook-drain", { method: "POST" });
    const session = await waitFor(async () => {
      const row = await sessionRow(sid);
      return row?.model_excel_path ? row : null;
    });
    assert.equal(session.ai_status, "done");
  });
});
