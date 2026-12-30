const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const db = require("../db");
const { hashPassword } = require("../auth");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
// The server under test must run with PARSEFLOW_API_URL=http://127.0.0.1:<this port>
const STUB_PORT = Number(process.env.PARSEFLOW_STUB_PORT || 3199);

const KEY_OK = "pf_live_okokOKOK1234okokOKOK5678okok";
const KEY_OTHER = "pf_live_otherOTHER1234otherOTHER56";
const KEY_NOSCOPE = "pf_live_noscopeNOSCOPE1234noscope9";
const KEY_REVOKED = "pf_live_revokedREVOKED1234revoked9";

const PRICING = {
  currency: "INR",
  tax_label: "GST",
  tax_rate_percent: 18,
  packages: [
    { code: "starter", name: "Starter", description: "Small teams", currency: "INR", price_amount: "499.00", total_with_gst: "588.82", credits: 1000, validity_days: 90, is_featured: false, is_custom_pricing: false, price_per_1k: "499.00", savings_percent: null, features: ["1,000 credits"] },
    { code: "growth", name: "Growth", description: "Busy agencies", currency: "INR", price_amount: "1999.00", total_with_gst: "2358.82", credits: 5000, validity_days: 180, is_featured: true, is_custom_pricing: false, price_per_1k: "399.80", savings_percent: 20, features: ["5,000 credits"] },
  ],
};

async function api(urlPath, options = {}) {
  const res = await fetch(BASE + urlPath, options);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { res, body, text };
}
const J = (token, method, body) => ({
  method,
  headers: { "Content-Type": "application/json", "x-auth-token": token },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const H = (token) => ({ headers: { "x-auth-token": token } });

describe("ParseFlow credits & plans inside BillMaster", () => {
  const stamp = Date.now();
  const sfx = String(stamp).slice(-5);
  let stub;
  let revokedNow = new Set([KEY_REVOKED]);
  let orgA;
  let orgB;
  let admA;
  let admB;
  let mgrA;
  let agtA;

  before(async () => {
    stub = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/v1/public/pricing") return res.end(JSON.stringify(PRICING));
      if (req.url === "/api/v1/account/wallet") {
        const key = (req.headers.authorization || "").replace(/^Bearer /, "");
        if (key === KEY_NOSCOPE) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ detail: "missing wallet:read" }));
        }
        if (revokedNow.has(key) || ![KEY_OK, KEY_OTHER].includes(key)) {
          res.statusCode = 401;
          return res.end(JSON.stringify({ detail: "Invalid or revoked API key." }));
        }
        const credits = key === KEY_OK ? 4321 : 50;
        return res.end(
          JSON.stringify({
            organisation_name: key === KEY_OK ? "PF Acme" : "PF Other",
            available_credits: credits,
            total_purchased_credits: 5000,
            total_consumed_credits: 5000 - credits,
            low_credit_threshold: 100,
            low_credit_alert_active: credits <= 100,
            is_demo: false,
          })
        );
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise((r) => stub.listen(STUB_PORT, "127.0.0.1", r));

    await db.initTables();
    const a = await db.createOrganization({ name: `PFA_${stamp}`, slug: `pfa-${stamp}` });
    const b = await db.createOrganization({ name: `PFB_${stamp}`, slug: `pfb-${stamp}` });
    orgA = a.id;
    orgB = b.id;
    await db.createTenantAdmin(orgA, `pfadm_${stamp}`, "", hashPassword("pfadm-pass-1"));
    await db.createTenantAdmin(orgB, `pfbdm_${stamp}`, "", hashPassword("pfbdm-pass-1"));
    admA = (await api("/api/login", J("", "POST", { identifier: `pfadm_${stamp}`, password: "pfadm-pass-1" }))).body.token;
    admB = (await api("/api/login", J("", "POST", { identifier: `pfbdm_${stamp}`, password: "pfbdm-pass-1" }))).body.token;
    await api("/api/managers", J(admA, "POST", { username: `pfmgr_${stamp}`, phone: `91672${sfx}`, password: "pfmgr-pass-1" }));
    await api("/api/agents", J(admA, "POST", { username: `pfagt_${stamp}`, phone: `91673${sfx}`, password: "pfagt-pass-1" }));
    mgrA = (await api("/api/login", J("", "POST", { identifier: `pfmgr_${stamp}`, password: "pfmgr-pass-1" }))).body.token;
    agtA = (await api("/api/login", J("", "POST", { identifier: `pfagt_${stamp}`, password: "pfagt-pass-1" }))).body.token;
  });

  after(async () => {
    if (orgA) await db.deleteOrganization(orgA);
    if (orgB) await db.deleteOrganization(orgB);
    await db.pool.end();
    await new Promise((r) => stub.close(r));
  });

  it("not connected: shows ParseFlow plans, no wallet", async () => {
    const r = await api("/api/parseflow/summary", H(admA));
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.body.connected, false);
    assert.equal(r.body.wallet, null);
    assert.equal(r.body.plans.ok, true);
    assert.deepEqual(r.body.plans.plans.map((p) => p.code), ["starter", "growth"]);
    assert.equal(r.body.plans.plans[1].price, 1999);
  });

  it("only admins can see or change the ParseFlow connection", async () => {
    for (const t of [mgrA, agtA]) {
      assert.equal((await api("/api/parseflow/summary", H(t))).res.status, 403);
      assert.equal((await api("/api/settings/parseflow", J(t, "PUT", { apiKey: KEY_OK }))).res.status, 403);
      assert.equal((await api("/api/settings/parseflow", J(t, "DELETE"))).res.status, 403);
    }
    assert.equal((await api("/api/parseflow/summary")).res.status, 401);
  });

  it("rejects malformed, revoked and under-scoped keys without saving them", async () => {
    const bad = await api("/api/settings/parseflow", J(admA, "PUT", { apiKey: "sk-something" }));
    assert.equal(bad.res.status, 400);
    const rev = await api("/api/settings/parseflow", J(admA, "PUT", { apiKey: KEY_REVOKED }));
    assert.equal(rev.res.status, 400);
    assert.equal(rev.body.code, "invalid_key");
    const scope = await api("/api/settings/parseflow", J(admA, "PUT", { apiKey: KEY_NOSCOPE }));
    assert.equal(scope.res.status, 400);
    assert.equal(scope.body.code, "missing_scope");
    assert.equal((await api("/api/settings/parseflow", J(admA, "PUT", { apiKey: ["x"] }))).res.status, 400);
    assert.equal((await api("/api/parseflow/summary", H(admA))).body.connected, false);
  });

  it("connecting a valid key shows remaining credits; the key itself is never returned", async () => {
    await api("/api/settings/parseflow/alerts", J(admA, "PUT", { limits: [100] }));
    const put = await api("/api/settings/parseflow", J(admA, "PUT", { apiKey: KEY_OK }));
    assert.equal(put.res.status, 200, put.text);
    assert.equal(put.body.connected, true);
    assert.equal(put.body.keyHint, "pf_live_okok…okok");
    assert.ok(!put.text.includes(KEY_OK));

    const s = await api("/api/parseflow/summary", H(admA));
    assert.equal(s.body.connected, true);
    assert.equal(s.body.wallet.availableCredits, 4321);
    assert.equal(s.body.wallet.organisationName, "PF Acme");
    assert.equal(s.body.wallet.lowCreditAlert, false);
    assert.equal(s.body.walletError, null);
    assert.ok(!s.text.includes(KEY_OK));

    for (const p of ["/api/org/plan", "/api/me", "/api/settings/permissions"]) {
      const r = await api(p, H(admA));
      assert.ok(!r.text.includes(KEY_OK), `${p} must not leak the ParseFlow key`);
    }
  });

  it("each organisation sees only its own ParseFlow balance", async () => {
    assert.equal((await api("/api/parseflow/summary", H(admB))).body.connected, false);
    await api("/api/settings/parseflow", J(admB, "PUT", { apiKey: KEY_OTHER }));
    const b = await api("/api/parseflow/summary", H(admB));
    assert.equal(b.body.wallet.availableCredits, 50);
    assert.equal(b.body.wallet.lowCreditAlert, true);
    assert.equal((await api("/api/parseflow/summary", H(admA))).body.wallet.availableCredits, 4321);
  });

  it("a key revoked later in ParseFlow shows an error instead of stale credits", async () => {
    revokedNow.add(KEY_OK);
    try {
      const s = await api("/api/parseflow/summary?refresh=1", H(admA));
      assert.equal(s.res.status, 200);
      assert.equal(s.body.connected, true);
      assert.equal(s.body.wallet, null);
      assert.equal(s.body.walletError.code, "invalid_key");
      assert.equal(s.body.plans.ok, true, "plans still load");
    } finally {
      revokedNow.delete(KEY_OK);
    }
  });

  it("a Super Admin viewing the org can see credits but cannot change the key", async () => {
    assert.equal((await api("/api/settings/parseflow", J(admA, "PUT", { apiKey: KEY_OK }))).res.status, 200);
    const sa = await api("/api/superadmin/login", J("", "POST", {
      username: process.env.SUPERADMIN_USERNAME || "superadmin",
      password: process.env.SUPERADMIN_PASSWORD || "superadmin123",
    }));
    assert.equal(sa.res.status, 200, sa.text);
    const imp = await api(`/api/superadmin/orgs/${orgA}/impersonate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-superadmin-token": sa.body.token },
      body: "{}",
    });
    assert.equal(imp.res.status, 200, imp.text);
    const t = imp.body.token;
    try {
      const s = await api("/api/parseflow/summary", H(t));
      assert.equal(s.res.status, 200);
      assert.equal(s.body.connected, true);
      assert.ok(!s.text.includes(KEY_OK));
      assert.equal((await api("/api/settings/parseflow", J(t, "PUT", { apiKey: KEY_OTHER }))).res.status, 403);
      assert.equal((await api("/api/settings/parseflow", J(t, "DELETE"))).res.status, 403);
      assert.equal((await api("/api/parseflow/summary", H(admA))).body.wallet.availableCredits, 4321, "key unchanged");
    } finally {
      await api("/api/impersonation/exit", J(t, "POST", {}));
    }
  });

  it("disconnect removes the key", async () => {
    const d = await api("/api/settings/parseflow", J(admA, "DELETE"));
    assert.equal(d.res.status, 200);
    const s = await api("/api/parseflow/summary", H(admA));
    assert.equal(s.body.connected, false);
    assert.equal(s.body.wallet, null);
  });
});
