const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createParseflowClient, resolveParseflowConfig } = require("../parseflow-client");
const { parseAlertLimits, creditAlert, createCreditMeter, DEFAULT_ALERT_LIMITS } = require("../parseflow-credits");
const ui = require("../public/parseflow-ui");

const KEY = "pf_live_abcdEFGH1234ijklMNOP5678qrst";
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const client = (fetchImpl) => createParseflowClient({ baseUrl: "http://pf.local", fetchImpl });
const USE = { credits: 170, idempotencyKey: "idem-1", reference: "session-1", description: "G · 1PM" };
const W = (n, extra = {}) => ({ availableCredits: n, lowCreditThreshold: 100, lowCreditAlert: n <= 100, ...extra });

describe("ParseFlow configuration", () => {
  it("defaults to the hosted ParseFlow", () => {
    const c = resolveParseflowConfig({});
    assert.equal(c.apiUrl, "https://parseflow-api.vercel.app");
    assert.equal(c.rechargeUrl, "https://parseflow-web.vercel.app/console/credits");
    assert.equal(c.checkoutUrl, "https://parseflow-web.vercel.app/console/checkout");
    assert.equal(c.pricingUrl, "https://parseflow-web.vercel.app/pricing");
    assert.equal(c.creditsPerMessage, 1);
    assert.equal(c.testBypass, false);
  });
  it("honours overrides and ignores a localhost override on Render", () => {
    const c = resolveParseflowConfig({ PARSEFLOW_API_URL: "http://x/", PARSEFLOW_CONSOLE_URL: "https://pf.example/console/credits/", PARSEFLOW_CREDITS_PER_MESSAGE: "3" });
    assert.equal(c.apiUrl, "http://x");
    assert.equal(c.rechargeUrl, "https://pf.example/console/credits");
    assert.equal(c.pricingUrl, "https://pf.example/pricing");
    assert.equal(c.creditsPerMessage, 3);
    assert.equal(resolveParseflowConfig({ RENDER: "true", PARSEFLOW_API_URL: "http://127.0.0.1:8100" }).apiUrl, "https://parseflow-api.vercel.app");
    for (const bad of ["0", "-2", "1.5", "abc", "999999"]) assert.equal(resolveParseflowConfig({ PARSEFLOW_CREDITS_PER_MESSAGE: bad }).creditsPerMessage, 1);
  });
  it("the test bypass can never apply in production", () => {
    assert.equal(resolveParseflowConfig({ WHATSAPP_STUB: "1" }).testBypass, true);
    assert.equal(resolveParseflowConfig({ WHATSAPP_STUB: "1", RENDER: "true" }).testBypass, false);
    assert.equal(resolveParseflowConfig({ WHATSAPP_STUB: "1", NODE_ENV: "production" }).testBypass, false);
  });
});

describe("ParseFlow client: spending credits", () => {
  it("posts one idempotent charge", async () => {
    let call;
    const r = await client(async (url, o) => { call = { url, o }; return resp(200, { id: "pf_req_1", credits_charged: 170, balance_after: 30, idempotent_replay: false }); }).chargeUsage(KEY, USE);
    assert.equal(call.url, "http://pf.local/api/v1/account/usage");
    assert.equal(call.o.method, "POST");
    assert.equal(call.o.headers["Idempotency-Key"], "idem-1");
    assert.equal(call.o.headers.Authorization, `Bearer ${KEY}`);
    assert.deepEqual(JSON.parse(call.o.body), { units: 170, reference: "session-1", description: "G · 1PM" });
    assert.deepEqual(r, { ok: true, id: "pf_req_1", creditsCharged: 170, balanceAfter: 30, replay: false });
  });
  it("maps failures and refuses odd responses", async () => {
    for (const [f, code] of [[() => resp(401, {}), "invalid_key"], [() => resp(402, {}), "insufficient_credits"], [() => resp(403, {}), "missing_scope"],
      [() => resp(409, {}), "conflict"], [() => resp(500, {}), "unavailable"], [() => { throw new Error("x"); }, "unreachable"],
      [() => resp(200, {}), "bad_response"], [() => resp(200, { id: "a", credits_charged: 5, balance_after: 1 }), "bad_response"]]) {
      const r = await client(async () => f()).chargeUsage(KEY, USE);
      assert.equal(r.code, code);
      assert.ok(!r.message.includes(KEY));
    }
  });
  it("reports whether a key may spend credits", async () => {
    const r = await client(async () => resp(200, { available_credits: 5, can_meter_usage: false })).getWallet(KEY);
    assert.equal(r.canSpend, false);
  });
});

describe("alert limits", () => {
  it("defaults to 10,000 and normalises input", () => {
    assert.deepEqual(DEFAULT_ALERT_LIMITS, [10000]);
    assert.deepEqual(parseAlertLimits([500, 10000, 500]).limits, [10000, 500]);
    assert.deepEqual(parseAlertLimits([]).limits, []);
    for (const bad of [null, "5", 5, [0], [-1], [1.5], ["100"], [null], [1e12], [1, 2, 3, 4, 5, 6]]) assert.ok(parseAlertLimits(bad).error, JSON.stringify(bad));
  });
  it("picks the right alert", () => {
    const a = (wallet, limits = [10000, 2000], extra = {}) => creditAlert({ connected: true, wallet, limits, ...extra });
    assert.equal(a(W(10001)), null);
    assert.deepEqual(a(W(10000)), { level: "low", limit: 10000 });
    assert.deepEqual(a(W(1500)), { level: "low", limit: 2000 });
    assert.equal(a(W(50), []), null);
    assert.equal(a(W(0), []).level, "empty");
    assert.equal(a(W(50000), [10000], { canSpend: false }).level, "blocked");
    assert.equal(creditAlert({ connected: false }).level, "disconnected");
    assert.equal(creditAlert({ connected: true, wallet: null, error: { code: "invalid_key" } }).level, "blocked");
    assert.equal(creditAlert({ connected: true, wallet: null, error: { code: "unreachable" } }).level, "unavailable");
  });
});

describe("credit meter", () => {
  function setup({ key = KEY, balance = 1000, perMessage = 1, enforced = true } = {}) {
    const rows = new Map();
    const st = { key, balance, calls: [], fail: null };
    const store = {
      getParseflowIntegration: async () => (st.key ? { apiKey: st.key } : null),
      getCreditCharge: async (id) => rows.get(id) || null,
      reserveCreditCharge: async (c) => { if (!rows.has(c.sessionId)) rows.set(c.sessionId, { ...c, idempotencyKey: `i${c.sessionId}`, status: "pending" }); return rows.get(c.sessionId); },
      releaseCreditCharge: async (id) => rows.delete(id),
      completeCreditCharge: async (id, ref) => Object.assign(rows.get(id), { status: "charged", ref }),
    };
    const pf = {
      getWallet: async () => (st.walletFail ? { ok: false, code: st.walletFail, message: "down" } : { ok: true, wallet: W(st.balance), canSpend: st.canSpend ?? true }),
      chargeUsage: async (_k, u) => {
        st.calls.push(u);
        await new Promise((r) => setTimeout(r, 5));
        if (st.fail) return { ok: false, code: st.fail, message: "nope" };
        if (u.credits > st.balance) return { ok: false, code: "insufficient_credits", message: "low" };
        st.balance -= u.credits;
        return { ok: true, id: "pf_1", creditsCharged: u.credits, balanceAfter: st.balance, replay: false };
      },
    };
    const meter = createCreditMeter({ store, client: pf, creditsPerMessage: perMessage, isEnforced: () => enforced });
    const charge = (messages = 10, sessionId = 1) => meter.charge({ orgId: 1, sessionId, messages, description: "d" });
    return { st, rows, meter, charge };
  }
  it("charges per message once, even when called concurrently", async () => {
    const t = setup({ perMessage: 2 });
    const [a, b] = await Promise.all([t.charge(), t.charge()]);
    assert.deepEqual([a.creditsCharged, b.creditsCharged], [20, 0]);
    assert.equal(t.st.calls.length, 1);
    assert.equal(t.st.balance, 980);
  });
  it("retries with the same key and amount after an unknown outcome", async () => {
    const t = setup();
    t.st.fail = "unreachable";
    const r = await t.charge(10);
    assert.equal(r.status, 503);
    t.st.fail = null;
    assert.equal((await t.charge(99)).creditsCharged, 10);
    assert.deepEqual(t.st.calls[0], t.st.calls[1]);
  });
  it("blocks without a connection, permission or credits", async () => {
    assert.equal((await setup({ key: null }).charge()).code, "PARSEFLOW_NOT_CONNECTED");
    const poor = await setup({ balance: 5 }).charge();
    assert.deepEqual([poor.status, poor.code], [402, "PARSEFLOW_INSUFFICIENT_CREDITS"]);
    const t = setup();
    t.st.canSpend = false;
    assert.equal((await t.charge()).code, "PARSEFLOW_NOT_CONNECTED");
    t.st.canSpend = true;
    await t.charge();
    t.st.key = null;
    assert.equal((await t.charge()).code, "PARSEFLOW_NOT_CONNECTED", "re-uploads also need a connection");
    t.st.key = KEY; t.st.walletFail = "invalid_key";
    assert.equal((await t.charge()).code, "PARSEFLOW_NOT_CONNECTED");
    t.st.walletFail = "unreachable";
    assert.equal((await t.charge()).code, "PARSEFLOW_UNAVAILABLE");
  });
  it("rejects impossible amounts and honours the test bypass", async () => {
    const empty = setup();
    assert.deepEqual(await empty.charge(0), { ok: true, creditsCharged: 0 });
    assert.equal(empty.rows.size, 0);
    assert.equal((await empty.charge(3)).creditsCharged, 3);
    assert.equal((await setup().charge(-1)).ok, false);
    const poor = setup({ balance: 5 });
    await poor.charge(10);
    poor.st.balance = 100;
    assert.equal((await poor.charge(20)).creditsCharged, 20, "repriced after a definite refusal");
    assert.equal((await setup({ perMessage: 1000 }).charge(5000)).ok, false);
    const off = setup({ key: null, enforced: false });
    assert.deepEqual(await off.charge(), { ok: true, creditsCharged: 0 });
  });
});

describe("credit alerts in the UI", () => {
  const S = { connected: true, wallet: W(9000), alert: { level: "low", limit: 10000 }, alertLimits: [10000], creditsPerMessage: 1,
    consoleUrl: "https://pf.example/console/credits", checkoutUrl: "https://pf.example/console/checkout", pricingUrl: "https://pf.example/pricing" };
  it("low balance offers recharge", () => {
    const v = ui.creditAlertView(S);
    assert.match(v.message, /9,000/);
    assert.match(v.message, /10,000/);
    assert.equal(v.action.href, S.consoleUrl);
    assert.match(v.action.label, /Recharge/);
    assert.equal(ui.creditAlertView({ ...S, alert: null }), null);
    assert.equal(ui.creditAlertView({ ...S, consoleUrl: "javascript:alert(1)" }).action.href, undefined);
  });
  it("disconnected explains what still works", () => {
    const v = ui.creditAlertView({ connected: false, alert: { level: "disconnected" } });
    assert.match(v.message, /Excel/);
    assert.match(v.message, /AI processing/);
    assert.equal(v.action.settings, true);
    const staff = ui.creditAlertView({ staff: true, alert: { level: "disconnected" } });
    assert.match(staff.message, /admin/);
    assert.equal(staff.action, null);
    assert.match(ui.creditAlertView({ ...S, wallet: W(0), alert: { level: "empty" } }).action.label, /Recharge/);
  });
  it("settings show limits, cost and plan links", () => {
    const html = ui.renderCreditLimitsHtml(S);
    assert.match(html, /value="10000"/);
    assert.match(html, /data-pf-limit-add/);
    assert.match(ui.renderParseflowConnectionHtml(S), /1 credit per message/);
    assert.match(ui.renderParseflowConnectionHtml(S), /Recharge/);
    const plans = ui.renderParseflowPlansHtml({ ok: true, plans: [{ code: "a&b", name: "A", credits: 5, price: 1 }] }, S);
    assert.match(plans, /checkout\?package=a%26b/);
  });
  it("the old BillMaster pricing page is gone", () => {
    const pub = path.join(__dirname, "..", "public");
    assert.equal(fs.existsSync(path.join(pub, "pricing.html")), false);
    for (const f of ["index.html", "sw.js", "superadmin/index.html"]) assert.doesNotMatch(fs.readFileSync(path.join(pub, f), "utf8"), /pricing\.html|"\/pricing"/, f);
    for (const f of ["index.html", "manager.html", "agent.html"]) assert.match(fs.readFileSync(path.join(pub, f), "utf8"), /id="creditBanner"/, f);
  });
});
