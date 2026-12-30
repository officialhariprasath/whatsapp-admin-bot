const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const db = require("../db");
const { hashPassword } = require("../auth");
const { startParseflowStub, modelBill, uploadModel } = require("./helpers/parseflow-stub");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const KEY = "pf_live_meterMETER1234meterMETER56";
const KEY_RO = "pf_live_readonlyREADONLY1234readonly";

async function api(url, token, method = "GET", body) {
  const res = await fetch(BASE + url, { method, redirect: "manual", headers: { "Content-Type": "application/json", "x-auth-token": token || "" }, body: body && JSON.stringify(body) });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, body: data, text, headers: res.headers };
}

describe("ParseFlow credit spending", () => {
  const stamp = Date.now(), sfx = String(stamp).slice(-6);
  const G = `PFC${sfx}`, PHONE = `9197${sfx}11`;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  let pf, org, org2, adm, adm2, mgr, agt, n = 0;
  const sessions = [];
  const w = () => pf.wallets[KEY];
  const summary = async (t = adm) => (await api("/api/parseflow/summary?refresh=1", t)).body;
  const up = (sid, o, t = adm) => uploadModel(BASE, t, sid, o);
  const connect = (apiKey = KEY) => api("/api/settings/parseflow", adm, "PUT", { apiKey });
  const limits = (l, t = adm) => api("/api/settings/parseflow/alerts", t, "PUT", { limits: l });
  const processed = async (sid) => Boolean((await db.getSessionById(sid)).model_uploaded_at);
  async function session(count = 3) {
    const sid = await db.createSession(G, `S${++n}`, PHONE, date);
    for (let i = 0; i < count; i++) await db.addMessage(sid, `A ${i} 10`);
    await db.endSession(sid, null);
    sessions.push(sid);
    return sid;
  }
  async function wa(msg) {
    await api("/webhook", "", "POST", { entry: [{ changes: [{ value: { messages: [{ from: PHONE, ...msg }] } }] }] });
    await api("/api/test/webhook-drain", "", "POST");
  }
  const say = (body) => wa({ type: "text", text: { body } });
  const pick = (id) => wa({ type: "interactive", interactive: { list_reply: { id } } });

  before(async () => {
    pf = await startParseflowStub();
    pf.wallets[KEY] = { credits: 20000 };
    pf.wallets[KEY_RO] = { credits: 20000, canMeter: false };
    await db.initTables();
    org = (await db.createOrganization({ name: `PFC_${stamp}`, slug: `pfc-${stamp}` })).id;
    org2 = (await db.createOrganization({ name: `PFD_${stamp}`, slug: `pfd-${stamp}` })).id;
    const login = async (identifier) => (await api("/api/login", "", "POST", { identifier, password: "pfc-pass-12" })).body.token;
    await db.createTenantAdmin(org, `pfc_${stamp}`, "", hashPassword("pfc-pass-12"));
    await db.createTenantAdmin(org2, `pfd_${stamp}`, "", hashPassword("pfc-pass-12"));
    adm = await login(`pfc_${stamp}`); adm2 = await login(`pfd_${stamp}`);
    const m = (await api("/api/managers", adm, "POST", { username: `pfcm_${stamp}`, phone: `9197${sfx}22`, password: "pfc-pass-12" })).body.manager;
    const a = (await api("/api/agents", adm, "POST", { username: `pfca_${stamp}`, phone: PHONE, password: "pfc-pass-12" })).body.agent;
    await api("/api/groups", adm, "POST", { code: G, times: ["1PM"], managerIds: [m.id], agentIds: [a.id] });
    mgr = await login(`pfcm_${stamp}`); agt = await login(`pfca_${stamp}`);
    assert.equal((await api("/api/test/parseflow-enforce", "", "POST", { orgId: org })).status, 200);
  });
  after(async () => {
    for (const sid of sessions) {
      const s = await db.getSessionById(sid);
      for (const p of [s?.model_excel_path, s?.excel_path]) try { if (p) fs.unlinkSync(p); } catch {}
    }
    if (org) await api("/api/test/parseflow-enforce", "", "POST", { orgId: org, on: false });
    for (const o of [org, org2]) if (o) await db.deleteOrganization(o);
    await db.pool.end();
    await pf.close();
  });

  let waSession;
  it("without ParseFlow, messages arrive and Excel is saved but AI output is refused", async () => {
    await say("start"); await pick(`GROUP_${G}`); await pick("TIME_1PM");
    await say("A 1 10"); await say("A 2 10"); await say("end");
    const { rows } = await db.pool.query("SELECT * FROM sessions WHERE group_code = $1", [G]);
    assert.equal(rows.length, 1);
    waSession = rows[0].id; sessions.push(waSession);
    assert.equal(rows[0].message_count, 2);
    assert.equal(rows[0].status, "excel_ready");
    assert.equal((await api(`/api/download/${waSession}`, adm)).status, 200);
    for (const t of [adm, mgr]) {
      const r = await up(waSession, {}, t);
      assert.equal(r.status, 402);
      assert.equal(r.body.code, "PARSEFLOW_NOT_CONNECTED");
    }
    assert.equal(await processed(waSession), false);
    assert.equal((await summary()).alert.level, "disconnected");
  });

  it("staff who upload see the block without wallet details", async () => {
    const r = await api("/api/parseflow/status", mgr);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { alert: { level: "disconnected" } });
    assert.deepEqual((await api("/api/parseflow/status", agt)).body, { alert: null });
    assert.equal((await api("/api/parseflow/status")).status, 401);
  });

  it("refuses a key that cannot spend credits", async () => {
    const r = await connect(KEY_RO);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /process:text/);
    assert.equal((await connect()).status, 200);
    const s = await summary();
    assert.equal(s.alert, null);
    assert.equal(s.creditsPerMessage, 1);
    assert.match(s.consoleUrl, /^https?:\/\/.+\/console\/credits$/);
    assert.match(s.pricingUrl, /\/pricing$/);
  });

  it("invalid uploads cost nothing", async () => {
    assert.equal((await up(waSession, { buf: Buffer.from("junk") })).status, 400);
    assert.equal((await up(waSession, { name: `1_OTHER_${date}_1PM_BILL.xlsm`, qs: "" })).status, 409);
    assert.equal((await up(waSession, { buf: modelBill(1, "x".repeat(40)) })).status, 400);
    assert.equal((await up(waSession, {}, adm2)).status, 403);
    assert.equal(pf.charges.length, 0);
  });

  it("charges once per session, even for parallel uploads", async () => {
    pf.delayMs = 100;
    const rs = await Promise.all([up(waSession), up(waSession), up(waSession)]);
    pf.delayMs = 0;
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
    assert.equal(rs.reduce((t, r) => t + r.body.creditsCharged, 0), 2);
    assert.equal(pf.charges.length, 1);
    assert.match(pf.charges[0].description, new RegExp(G));
    assert.equal((await api("/api/parseflow/summary", adm)).body.wallet.availableCredits, 19998, "cache refreshed");
    assert.equal((await up(waSession, { qs: "?force=1&mode=reset" })).body.creditsCharged, 0);
    assert.equal(w().credits, 19998);
  });

  it("a session with no stored messages is charged per SI", async () => {
    const sid = await session(0);
    assert.equal((await up(sid, { buf: modelBill(0) })).status, 200);
    assert.equal((await up(sid, { buf: modelBill(4) })).body.creditsCharged, 4);
    const before = w().credits;
    assert.equal((await up(await session(2), {}, mgr)).body.creditsCharged, 0, "hidden from staff");
    assert.equal(w().credits, before - 2);
  });

  it("a lost reply from ParseFlow never double charges", async () => {
    const sid = await session(5), before = w().credits;
    pf.mode = "lost";
    const r = await up(sid);
    pf.mode = "ok";
    assert.equal(r.status, 503);
    assert.equal(await processed(sid), false);
    assert.equal((await up(sid)).status, 200);
    assert.equal(w().credits, before - 5);
  });

  it("insufficient credits block processing until recharged", async () => {
    const sid = await session(6);
    w().credits = 5;
    const r = await up(sid);
    assert.equal(r.status, 402);
    assert.equal(r.body.code, "PARSEFLOW_INSUFFICIENT_CREDITS");
    assert.match(r.body.error, /6/);
    const staff = await up(sid, {}, mgr);
    assert.equal(staff.status, 402);
    assert.doesNotMatch(staff.body.error, /\d/, "staff do not see amounts");
    w().credits = 0;
    assert.equal((await summary()).alert.level, "empty");
    assert.equal((await api("/api/parseflow/status", mgr)).body.alert.level, "empty");
    w().credits = 6;
    assert.equal((await up(sid)).status, 200);
    assert.equal(w().credits, 0);
    assert.equal((await up(sid)).status, 200, "paid sessions can be re-uploaded at zero balance");
  });

  it("an outage blocks processing and is reported", async () => {
    const sid = await session();
    w().credits = 20000;
    pf.mode = "down";
    try {
      assert.equal((await up(sid)).status, 503);
      assert.equal((await up(waSession)).status, 503);
      assert.equal((await summary()).alert.level, "unavailable");
    } finally { pf.mode = "ok"; }
    assert.equal(await processed(sid), false);
  });

  it("alert limits are per organisation and admin only", async () => {
    assert.deepEqual((await summary()).alertLimits, [10000]);
    assert.equal((await limits([5000, 25000])).status, 200);
    let s = await summary();
    assert.deepEqual(s.alertLimits, [25000, 5000]);
    assert.deepEqual(s.alert, { level: "low", limit: 25000 });
    assert.equal(s.wallet.lowCreditAlert, true);
    assert.equal(s.wallet.lowCreditThreshold, 25000);
    assert.equal((await api("/api/parseflow/status", mgr)).body.alert, null);
    assert.deepEqual((await summary(adm2)).alertLimits, [10000]);
    for (const bad of [[0], "x", [1.2], [1, 2, 3, 4, 5, 6]]) assert.equal((await limits(bad)).status, 400);
    for (const t of [mgr, agt]) assert.equal((await limits([1], t)).status, 403);
    assert.equal((await limits([1], "")).status, 401);
    assert.equal((await limits([100], adm2)).status, 200, "can be set before connecting");
    assert.equal((await summary(adm2)).connected, false);
    assert.equal((await limits([])).status, 200);
    s = await summary();
    assert.deepEqual([s.alertLimits, s.alert], [[], null]);
    await limits([30000]);
  });

  it("disconnecting blocks again and keeps the limits", async () => {
    await api("/api/settings/parseflow", adm, "DELETE");
    assert.equal((await up(waSession)).status, 402);
    assert.equal((await api(`/api/sessions/${waSession}/validation`, adm)).status, 200, "finished work stays available");
    await connect();
    assert.deepEqual((await summary()).alertLimits, [30000]);
  });

  it("the old pricing page redirects to ParseFlow", async () => {
    for (const p of ["/pricing", "/pricing.html"]) {
      const r = await api(p);
      assert.equal(r.status, 302);
      assert.match(r.headers.get("location"), /^https?:\/\/.+\/pricing$/);
    }
  });
});
