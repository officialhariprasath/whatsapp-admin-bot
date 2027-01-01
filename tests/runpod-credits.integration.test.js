const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const XLSX = require("xlsx");

process.env.PARSEFLOW_STUB_PORT = process.env.PARSEFLOW_STUB_PORT || "3198";

const db = require("../db");
const { hashPassword } = require("../auth");
const { startRunpodStub } = require("./helpers/runpod-stub");
const { startParseflowStub } = require("./helpers/parseflow-stub");

const ROOT = path.join(__dirname, "..");
const TEMPLATE_PATH = path.join(ROOT, "template_excel", "lottery_output.xlsm");
const PORT = 3132;
const BASE = `http://127.0.0.1:${PORT}`;
const PF_KEY = "pf_test_runpodCredits1234567890ab";

function makeBillBuffer() {
  const wb = XLSX.readFile(TEMPLATE_PATH, { bookVBA: true });
  wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet([
    ["SI.NO", "Input", "Confidence", "board", "no", "price", "set"],
    [1, "BC 04", "Na", "BC", "04", 12, 2],
  ]);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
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
      if (ping.status === 200) return child;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`Server did not start:\n${output}`);
}

describe("RunPod credit charging before GPU work", () => {
  const stamp = Date.now();
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const password = "rpc-pass-12";
  let stub;
  let pf;
  let child;
  let orgId;
  let token;
  let agentId;
  let group;

  async function api(urlPath, options = {}) {
    const res = await fetch(BASE + urlPath, options);
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) return { res, body: await res.json() };
    return { res, body: Buffer.from(await res.arrayBuffer()) };
  }

  async function prepareReadySession(slot, sessionDate = date) {
    const sid = await db.createSession(group, slot, `9194${String(stamp).slice(-6)}`, sessionDate);
    await db.addMessage(sid, "BC 04");
    await db.addMessage(sid, "A 12");
    const excelPath = path.join(ROOT, "exports", `credits_${sid}.xlsm`);
    fs.copyFileSync(TEMPLATE_PATH, excelPath);
    await db.completeExport(sid, excelPath);
    await db.setSessionAiState(sid, { status: "queued", error: null });
    return { sid, excelPath };
  }

  before(async () => {
    stub = await startRunpodStub();
    stub.state.resultBuffer = makeBillBuffer();
    pf = await startParseflowStub();
    pf.wallets[PF_KEY] = { credits: 50 };
    child = await startServer({
      RUNPOD_AUTO_PROCESS: "1",
      RUNPOD_API_URL: stub.url,
      RUNPOD_PROCESS_KEY: stub.state.apiKey,
      RUNPOD_POLL_INTERVAL_MS: "30",
      RUNPOD_POLL_TIMEOUT_MS: "4000",
      PARSEFLOW_API_URL: `http://127.0.0.1:${process.env.PARSEFLOW_STUB_PORT}`,
    });
    await db.initTables();
    const org = await db.createOrganization({ name: `RPC_${stamp}`, slug: `rpc-${stamp}` });
    orgId = org.id;
    const adminName = `rpcadm_${stamp}`;
    await db.createTenantAdmin(orgId, adminName, "", hashPassword(password));
    const login = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: adminName, password }),
    });
    assert.equal(login.res.status, 200, login.body.error);
    token = login.body.token;
    const phone = `9194${String(stamp).slice(-6)}`;
    const agentRes = await api("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": token },
      body: JSON.stringify({ username: `rpc_${stamp}`, phone, password }),
    });
    assert.equal(agentRes.res.status, 200, agentRes.body.error);
    agentId = agentRes.body.agent.id;
    group = `RPC${String(stamp).slice(-5)}`;
    const groupRes = await api("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": token },
      body: JSON.stringify({ code: group, times: ["1PM", "3PM", "8PM"], managerIds: [], agentIds: [agentId] }),
    });
    assert.equal(groupRes.res.status, 200, groupRes.body.error);
    await api("/api/test/parseflow-enforce", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgId }),
    });
  });

  after(async () => {
    if (child) child.kill();
    if (stub) await stub.close();
    if (pf) await pf.close();
    if (group) {
      try { await db.deleteGroup(group); } catch {}
    }
    if (orgId) {
      try { await db.deleteOrganization(orgId); } catch {}
    }
    try { await db.pool.end(); } catch {}
  });

  it("leaves Bot Excel ready when ParseFlow is not connected", async () => {
    const { sid, excelPath } = await prepareReadySession("1PM");
    const recovery = await api("/api/test/run-recovery", {
      method: "POST",
      headers: { "x-auth-token": token },
    });
    assert.equal(recovery.res.status, 200);
    const session = await waitFor(async () => {
      const row = await db.getSessionById(sid);
      return row?.ai_status === "failed" ? row : null;
    });
    assert.match(String(session.ai_error || ""), /ParseFlow/i);
    assert.equal(session.status, "excel_ready");
    assert.equal(Boolean(session.model_excel_path), false);
    const dl = await api(`/api/download/${sid}`, { headers: { "x-auth-token": token } });
    assert.equal(dl.res.status, 200);
    try { fs.unlinkSync(excelPath); } catch {}
  });

  it("charges credits once before GPU work and does not charge again on retry", async () => {
    const connect = await api("/api/settings/parseflow", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": token },
      body: JSON.stringify({ apiKey: PF_KEY }),
    });
    assert.equal(connect.res.status, 200, connect.body.error);

    stub.state.mode = "fail";
    stub.state.delayMs = 10;
    const beforeCredits = pf.wallets[PF_KEY].credits;
    const { sid, excelPath } = await prepareReadySession("3PM");
    await api("/api/test/run-recovery", { method: "POST" });
    await waitFor(async () => (await db.getSessionById(sid))?.ai_status === "failed");
    const afterFail = pf.wallets[PF_KEY].credits;
    assert.equal(beforeCredits - afterFail, 2);

    stub.state.mode = "ok";
    stub.state.resultBuffer = makeBillBuffer();
    const retry = await api(`/api/sessions/${sid}/ai-process`, {
      method: "POST",
      headers: { "x-auth-token": token },
    });
    assert.equal(retry.res.status, 200, retry.body.error);
    await api("/api/test/run-recovery", { method: "POST" });
    await waitFor(async () => (await db.getSessionById(sid))?.model_excel_path);
    assert.equal(pf.wallets[PF_KEY].credits, afterFail);
    const charge = await db.getCreditCharge(sid);
    assert.equal(charge?.status, "charged");
    try { fs.unlinkSync(excelPath); } catch {}
  });

  it("does not start GPU work when the wallet cannot cover the session", async () => {
    pf.wallets[PF_KEY].credits = 0;
    const before = stub.state.processCalls;
    const { sid, excelPath } = await prepareReadySession("8PM");
    await api("/api/test/run-recovery", { method: "POST" });
    const session = await waitFor(async () => {
      const row = await db.getSessionById(sid);
      return row?.ai_status === "failed" ? row : null;
    });
    assert.match(String(session.ai_error || ""), /credit/i);
    assert.equal(Boolean(session.model_excel_path), false);
    assert.equal(stub.state.processCalls, before);
    const dl = await api(`/api/download/${sid}`, { headers: { "x-auth-token": token } });
    assert.equal(dl.res.status, 200);
    try { fs.unlinkSync(excelPath); } catch {}
  });
});
