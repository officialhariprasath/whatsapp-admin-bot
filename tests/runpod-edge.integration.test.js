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

function makeBillBuffer(rawRows = [[1, "BC 04", "Na", "BC", "04", 12, 2]]) {
  const wb = XLSX.readFile(TEMPLATE_PATH, { bookVBA: true });
  wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet([["SI.NO", "Input", "Confidence", "board", "no", "price", "set"], ...rawRows]);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
}

async function waitFor(fn, { timeoutMs = 10000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

async function startServer(port, env) {
  const child = spawn(process.execPath, ["index.js"], {
    cwd: ROOT,
    env: { ...process.env, ...env, PORT: String(port), WHATSAPP_STUB: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d.toString(); });
  child.stderr.on("data", (d) => { output += d.toString(); });
  const started = Date.now();
  while (Date.now() - started < 15000) {
    if (child.exitCode != null) throw new Error(`Server exited early:\n${output}`);
    try {
      const ping = await fetch(`http://127.0.0.1:${port}/api/test/whatsapp-outbox`);
      if (ping.status === 200) return child;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`Server did not start:\n${output}`);
}

describe("RunPod automation edge cases", () => {
  const stamp = Date.now();
  const group = `RPE${String(stamp).slice(-5)}`;
  const phone = `9196${String(stamp).slice(-6)}`;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const port = 3128;
  const BASE = `http://127.0.0.1:${port}`;

  let stub;
  let child;
  let adminToken;
  let agentId;
  let otherOrgId;
  let otherAdminToken;

  async function api(urlPath, options = {}) {
    const res = await fetch(BASE + urlPath, options);
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) return { res, body: await res.json() };
    const buffer = Buffer.from(await res.arrayBuffer());
    return { res, buffer, body: buffer.toString("utf8") };
  }

  async function webhook(message) {
    await fetch(BASE + "/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: [{ changes: [{ value: { messages: [message] } }] }] }),
    });
    await fetch(BASE + "/api/test/webhook-drain", { method: "POST" });
  }

  async function postWebhook(message) {
    await fetch(BASE + "/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: [{ changes: [{ value: { messages: [message] } }] }] }),
    });
  }

  async function runSlot(slot, { drain = true } = {}) {
    await webhook({ from: phone, type: "text", text: { body: "start" } });
    await webhook({ from: phone, type: "interactive", interactive: { list_reply: { id: `GROUP_${group}` } } });
    await webhook({ from: phone, type: "interactive", interactive: { list_reply: { id: `TIME_${slot}` } } });
    await webhook({ from: phone, type: "text", text: { body: "BC 04" } });
    if (drain) await webhook({ from: phone, type: "text", text: { body: "/end" } });
    else await postWebhook({ from: phone, type: "text", text: { body: "/end" } });
    const { rows } = await db.pool.query(
      "SELECT id FROM sessions WHERE group_code = $1 AND slot = $2 ORDER BY id DESC LIMIT 1",
      [group, slot]
    );
    return rows[0].id;
  }

  before(async () => {
    stub = await startRunpodStub();
    stub.state.resultBuffer = makeBillBuffer();
    child = await startServer(port, {
      RUNPOD_AUTO_PROCESS: "1",
      RUNPOD_API_URL: stub.url,
      RUNPOD_PROCESS_KEY: stub.state.apiKey,
      RUNPOD_POLL_INTERVAL_MS: "30",
      RUNPOD_POLL_TIMEOUT_MS: "800",
    });
    await db.initTables();
    const login = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: "admin", password: "admin123" }),
    });
    adminToken = login.body.token;
    const agentRes = await api("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ username: `rpe_${stamp}`, phone, password: "rpe-pass-12" }),
    });
    agentId = agentRes.body.agent.id;
    const groupRes = await api("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        code: group,
        times: ["1PM", "2PM", "3PM", "4PM", "6PM", "8PM", "9PM", "10PM", "11AM"],
        managerIds: [],
        agentIds: [agentId],
      }),
    });
    assert.equal(groupRes.res.status, 200, groupRes.body.error);

    const org2 = await db.createOrganization({ name: `RPEOrg_${stamp}`, slug: `rpe-${stamp}` });
    otherOrgId = org2.id;
    const { hashPassword } = require("../auth");
    await db.createTenantAdmin(otherOrgId, `rpeadm_${stamp}`, "", hashPassword("rpe-admin-12"));
    const otherLogin = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: `rpeadm_${stamp}`, password: "rpe-admin-12" }),
    });
    otherAdminToken = otherLogin.body.token;
  });

  after(async () => {
    if (child) child.kill();
    if (stub) await stub.close();
    try { await api(`/api/groups/${group}`, { method: "DELETE", headers: { "x-auth-token": adminToken } }); } catch {}
    try { await db.deleteGroup(group); } catch {}
    if (agentId) {
      try { await api(`/api/agents/${agentId}`, { method: "DELETE", headers: { "x-auth-token": adminToken } }); } catch {}
    }
    if (otherOrgId) await db.deleteOrganization(otherOrgId);
    try { await db.pool.end(); } catch {}
  });

  it("keeps Bot Excel downloadable and refuses an invalid GPU workbook", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.resultBuffer = Buffer.from("not-an-excel-file");
    const sid = await runSlot("1PM");
    const session = await waitFor(async () => {
      const row = await db.getSessionById(sid);
      return row?.ai_status === "failed" ? row : null;
    });
    assert.equal(session.status, "excel_ready");
    assert.equal(Boolean(session.model_excel_path), false);
    const dl = await api(`/api/download/${sid}`, { headers: { "x-auth-token": adminToken } });
    assert.equal(dl.res.status, 200);
    const validation = await api(`/api/sessions/${sid}/validation`, { headers: { "x-auth-token": adminToken } });
    assert.equal(validation.res.status, 404);
  });

  it("marks AI failed when the GPU job times out", async () => {
    stub.state.mode = "hang";
    stub.state.delayMs = 0;
    const sid = await runSlot("3PM");
    const session = await waitFor(async () => {
      const row = await db.getSessionById(sid);
      return row?.ai_status === "failed" ? row : null;
    });
    assert.match(String(session.ai_error || ""), /timed out/i);
    stub.state.mode = "ok";
  });

  it("rejects retry from another organization and after a model is already saved", async () => {
    stub.state.mode = "fail";
    stub.state.delayMs = 10;
    const sid = await runSlot("6PM");
    await waitFor(async () => (await db.getSessionById(sid))?.ai_status === "failed");

    const cross = await api(`/api/sessions/${sid}/ai-process`, {
      method: "POST",
      headers: { "x-auth-token": otherAdminToken },
    });
    assert.equal(cross.res.status, 403);

    stub.state.mode = "ok";
    stub.state.resultBuffer = makeBillBuffer();
    const fd = new FormData();
    fd.append("file", new Blob([makeBillBuffer()]), `${sid}_${group}_${date}_6PM_BILL.xlsm`);
    const up = await api(`/api/sessions/${sid}/model-excel?force=1`, {
      method: "POST",
      headers: { "x-auth-token": adminToken },
      body: fd,
    });
    assert.equal(up.res.status, 200, up.body.error);

    const retry = await api(`/api/sessions/${sid}/ai-process`, {
      method: "POST",
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(retry.res.status, 409);
  });

  it("recovers an excel-ready session whose AI status was never queued", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.resultBuffer = makeBillBuffer();
    const sid = await db.createSession(group, "10PM", phone, date);
    await db.addMessage(sid, "BC 04");
    const excelPath = path.join(ROOT, "exports", `null_ai_${sid}.xlsm`);
    fs.mkdirSync(path.dirname(excelPath), { recursive: true });
    fs.copyFileSync(TEMPLATE_PATH, excelPath);
    await db.completeExport(sid, excelPath);
    const recovery = await api("/api/test/run-recovery", { method: "POST" });
    assert.equal(recovery.res.status, 200);
    const session = await waitFor(async () => {
      const row = await db.getSessionById(sid);
      return row?.model_excel_path ? row : null;
    });
    assert.equal(session.ai_status, "done");
    try { fs.unlinkSync(excelPath); } catch {}
  });

  it("does not auto-process historical excel-ready sessions that never had AI status", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.resultBuffer = makeBillBuffer();
    const before = stub.state.processCalls;
    const sid = await db.createSession(group, "10PM", phone, "2026-12-20");
    await db.addMessage(sid, "BC 04");
    const excelPath = path.join(ROOT, "exports", `legacy_null_ai_${sid}.xlsm`);
    fs.copyFileSync(TEMPLATE_PATH, excelPath);
    await db.completeExport(sid, excelPath);
    await db.pool.query("UPDATE sessions SET ended_at = NOW() - INTERVAL '3 days', ai_status = NULL WHERE id = $1", [sid]);
    const recovery = await api("/api/test/run-recovery", { method: "POST" });
    assert.equal(recovery.res.status, 200);
    await new Promise((r) => setTimeout(r, 300));
    const session = await db.getSessionById(sid);
    assert.equal(Boolean(session.model_excel_path), false);
    assert.equal(session.ai_status, null);
    assert.equal(stub.state.processCalls, before);
    try { fs.unlinkSync(excelPath); } catch {}
  });

  it("resumes a queued AI job through recovery after a simulated restart gap", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.resultBuffer = makeBillBuffer();
    const sid = await db.createSession(group, "8PM", phone, date);
    await db.addMessage(sid, "BC 04");
    const excelPath = path.join(ROOT, "exports", `recovery_${sid}.xlsm`);
    fs.mkdirSync(path.dirname(excelPath), { recursive: true });
    fs.copyFileSync(TEMPLATE_PATH, excelPath);
    await db.completeExport(sid, excelPath);
    await db.setSessionAiState(sid, { status: "queued", error: null });

    const recovery = await api("/api/test/run-recovery", { method: "POST" });
    assert.equal(recovery.res.status, 200);
    const session = await waitFor(async () => {
      const row = await db.getSessionById(sid);
      return row?.model_excel_path ? row : null;
    });
    assert.equal(session.ai_status, "done");
    try { fs.unlinkSync(excelPath); } catch {}
  });

  it("hides the GPU job id from session JSON after auto-processing", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.resultBuffer = makeBillBuffer();
    const sid = await runSlot("11AM");
    await waitFor(async () => (await db.getSessionById(sid))?.model_excel_path);
    const detail = await api(`/api/dashboard/sessions/${sid}`, { headers: { "x-auth-token": adminToken } });
    assert.equal(detail.res.status, 200);
    assert.equal("ai_job_id" in detail.body, false);
    assert.equal(detail.body.ai_status, "done");
    const raw = await api("/api/sessions/raw?date=" + date, { headers: { "x-auth-token": adminToken } });
    assert.equal(raw.res.status, 200);
    const row = (raw.body || []).find((s) => Number(s.id) === sid);
    assert.ok(row);
    assert.equal("ai_job_id" in row, false);
  });

  it("hides the GPU job id from SI approval session JSON", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.resultBuffer = makeBillBuffer();
    const sid = await runSlot("8PM");
    await waitFor(async () => (await db.getSessionById(sid))?.model_excel_path);
    const validation = await api(`/api/sessions/${sid}/validation`, { headers: { "x-auth-token": adminToken } });
    assert.equal(validation.res.status, 200);
    const item = (validation.body.items || [])[0];
    assert.ok(item);
    const approve = await api(`/api/sessions/${sid}/validation/${item.si_no}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ rows: item.raw_rows || item.approved_rows || [{ board: "BC", no: "04", price: 12, set: 2 }] }),
    });
    assert.equal(approve.res.status, 200, approve.body.error);
    assert.equal("ai_job_id" in (approve.body.session || {}), false);
  });

  it("processes two ended sessions one after another on the single GPU queue", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 250;
    stub.state.resultBuffer = makeBillBuffer();
    stub.state.inFlight = 0;
    stub.state.maxInFlight = 0;
    const firstPath = path.join(ROOT, "exports", `serial_a_${stamp}.xlsm`);
    const secondPath = path.join(ROOT, "exports", `serial_b_${stamp}.xlsm`);
    fs.copyFileSync(TEMPLATE_PATH, firstPath);
    fs.copyFileSync(TEMPLATE_PATH, secondPath);
    const first = await db.createSession(group, "2PM", phone, date);
    await db.addMessage(first, "BC 04");
    await db.completeExport(first, firstPath);
    await db.setSessionAiState(first, { status: "queued", error: null });
    const second = await db.createSession(group, "4PM", phone, date);
    await db.addMessage(second, "BC 04");
    await db.completeExport(second, secondPath);
    await db.setSessionAiState(second, { status: "queued", error: null });
    const recovery = await api("/api/test/run-recovery", { method: "POST" });
    assert.equal(recovery.res.status, 200);
    await waitFor(async () => (await db.getSessionById(first))?.model_excel_path);
    await waitFor(async () => (await db.getSessionById(second))?.model_excel_path);
    assert.equal(stub.state.maxInFlight, 1);
    try { fs.unlinkSync(firstPath); } catch {}
    try { fs.unlinkSync(secondPath); } catch {}
  });

  it("resumes a running GPU job after a restart instead of submitting the workbook again", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 40;
    stub.state.resultBuffer = makeBillBuffer();
    const prior = "2026-12-31";
    const sid = await db.createSession(group, "8PM", phone, prior);
    await db.addMessage(sid, "BC 04");
    const excelPath = path.join(ROOT, "exports", `resume_running_${sid}.xlsm`);
    fs.copyFileSync(TEMPLATE_PATH, excelPath);
    await db.completeExport(sid, excelPath);
    const submitted = await fetch(stub.url + "/v1/process", {
      method: "POST",
      headers: { "x-api-key": stub.state.apiKey, "Content-Type": "application/octet-stream" },
      body: Buffer.from("PK-bot-excel"),
    });
    const job = await submitted.json();
    const before = stub.state.processCalls;
    await db.setSessionAiState(sid, { status: "running", jobId: job.job_id, error: null, started: true });
    const recovery = await api("/api/test/run-recovery", { method: "POST" });
    assert.equal(recovery.res.status, 200);
    const session = await waitFor(async () => {
      const row = await db.getSessionById(sid);
      return row?.model_excel_path ? row : null;
    });
    assert.equal(session.ai_status, "done");
    assert.equal(stub.state.processCalls, before);
    try { fs.unlinkSync(excelPath); } catch {}
  });

  it("allows a manual re-upload after automatic processing succeeds", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.resultBuffer = makeBillBuffer();
    const { rows } = await db.pool.query(
      "SELECT id FROM sessions WHERE group_code = $1 AND slot = $2 AND session_date = $3 ORDER BY id DESC LIMIT 1",
      [group, "11AM", date]
    );
    const sid = rows[0].id;
    await waitFor(async () => (await db.getSessionById(sid))?.model_excel_path);
    const fd = new FormData();
    fd.append("file", new Blob([makeBillBuffer([[1, "MANUAL REUPLOAD", "Na", "BC", "04", 12, 2]])]), `${sid}_${group}_${date}_11AM_BILL.xlsm`);
    const up = await api(`/api/sessions/${sid}/model-excel?force=1`, {
      method: "POST",
      headers: { "x-auth-token": adminToken },
      body: fd,
    });
    assert.equal(up.res.status, 200, up.body.error);
    const items = await db.getSessionSiItems(sid);
    assert.match(String(items[0].input_text || ""), /MANUAL REUPLOAD/);
  });

  it("rejects unauthenticated retry and retry while AI is already running", async () => {
    stub.state.mode = "hang";
    stub.state.delayMs = 0;
    const sid = await db.createSession(group, "3PM", phone, "2026-12-30");
    await db.addMessage(sid, "BC 04");
    const excelPath = path.join(ROOT, "exports", `running_${sid}.xlsm`);
    fs.copyFileSync(TEMPLATE_PATH, excelPath);
    await db.completeExport(sid, excelPath);
    await db.setSessionAiState(sid, { status: "running", error: null, started: true });
    const anon = await api(`/api/sessions/${sid}/ai-process`, { method: "POST" });
    assert.equal(anon.res.status, 401);
    const running = await api(`/api/sessions/${sid}/ai-process`, {
      method: "POST",
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(running.res.status, 409);
    stub.state.mode = "ok";
    try { fs.unlinkSync(excelPath); } catch {}
  });

  it("marks AI failed when the Bot Excel file disappears before processing", async () => {
    const sid = await db.createSession(group, "6PM", phone, "2026-12-29");
    await db.addMessage(sid, "BC 04");
    const excelPath = path.join(ROOT, "exports", `missing_${sid}.xlsm`);
    fs.copyFileSync(TEMPLATE_PATH, excelPath);
    await db.completeExport(sid, excelPath);
    fs.unlinkSync(excelPath);
    await db.setSessionAiState(sid, { status: "queued", error: null });
    const recovery = await api("/api/test/run-recovery", { method: "POST" });
    assert.equal(recovery.res.status, 200);
    const session = await waitFor(async () => {
      const row = await db.getSessionById(sid);
      return row?.ai_status === "failed" ? row : null;
    });
    assert.match(String(session.ai_error || ""), /missing/i);
    assert.equal(session.status, "excel_ready");
  });

  it("does not auto-call RunPod when WhatsApp stub runs without RUNPOD_AUTO_PROCESS", async () => {
    const disabledPort = 3129;
    const disabled = await startServer(disabledPort, {
      RUNPOD_API_URL: stub.url,
      RUNPOD_PROCESS_KEY: stub.state.apiKey,
    });
    const before = stub.state.processCalls;
    try {
      const login = await fetch(`http://127.0.0.1:${disabledPort}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", identifier: "admin", password: "admin123" }),
      });
      assert.equal(login.status, 200);
      const sid = await db.createSession(group, "9PM", phone, date);
      await db.addMessage(sid, "BC 04");
      const excelPath = path.join(ROOT, "exports", `disabled_${sid}.xlsm`);
      fs.copyFileSync(TEMPLATE_PATH, excelPath);
      await db.completeExport(sid, excelPath);
      await db.setSessionAiState(sid, { status: "queued", error: null });
      await fetch(`http://127.0.0.1:${disabledPort}/api/test/run-recovery`, { method: "POST" });
      await new Promise((r) => setTimeout(r, 300));
      const row = await db.getSessionById(sid);
      assert.equal(Boolean(row.model_excel_path), false);
      assert.equal(stub.state.processCalls, before);
      try { fs.unlinkSync(excelPath); } catch {}
    } finally {
      disabled.kill();
    }
  });
});
