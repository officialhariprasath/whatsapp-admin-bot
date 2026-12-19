const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const SA_USER = process.env.SUPERADMIN_USERNAME || "superadmin";
const SA_PASS = process.env.SUPERADMIN_PASSWORD || "superadmin123";

async function json(path, options = {}) {
  const res = await fetch(BASE + path, options);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { res, body };
}

function post(path, body, headers = {}) {
  return json(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body || {}),
  });
}

function send(method, path, body, headers = {}) {
  return json(path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("super admin, tenancy and plans", () => {
  const stamp = Date.now().toString(36);
  const orgAdminUser = `org_admin_${stamp}`;
  const orgAdminPass = "org-pass-123";
  const groupCode = `ORGT${stamp}`.toUpperCase().slice(0, 16);
  let saToken;
  let defaultAdminToken;
  let orgId;
  let orgAdminToken;
  let planId;

  before(async () => {
    const sa = await post("/api/superadmin/login", { username: SA_USER, password: SA_PASS });
    assert.equal(sa.res.status, 200, JSON.stringify(sa.body));
    saToken = sa.body.token;

    const admin = await post("/api/login", { role: "admin", identifier: "admin", password: "admin123" });
    assert.equal(admin.res.status, 200);
    defaultAdminToken = admin.body.token;
  });

  after(async () => {
    if (orgId) await send("DELETE", `/api/superadmin/orgs/${orgId}`, undefined, { "x-superadmin-token": saToken });
    if (planId) await send("DELETE", `/api/superadmin/plans/${planId}`, undefined, { "x-superadmin-token": saToken });
  });

  it("does not accept super admin credentials on the normal login", async () => {
    const res = await post("/api/login", { identifier: SA_USER, password: SA_PASS });
    assert.equal(res.res.status, 401);
    const asAdmin = await post("/api/login", { role: "admin", identifier: SA_USER, password: SA_PASS });
    assert.equal(asAdmin.res.status, 401);
  });

  it("serves the hidden login page without linking it from the main login", async () => {
    const page = await fetch(BASE + "/superadmin/login");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("x-robots-tag") || "", /noindex/);
    const login = await (await fetch(BASE + "/login.html")).text();
    assert.equal(/superadmin/i.test(login), false);
  });

  it("rejects super admin routes for tenant admin tokens", async () => {
    const res = await json("/api/superadmin/orgs", { headers: { "x-superadmin-token": defaultAdminToken } });
    assert.equal(res.res.status, 401);
    const noHeader = await json("/api/superadmin/orgs", { headers: { "x-auth-token": defaultAdminToken } });
    assert.equal(noHeader.res.status, 401);
  });

  it("creates a plan and shows it on the public plans API", async () => {
    const created = await post(
      "/api/superadmin/plans",
      { name: `Test plan ${stamp}`, price_monthly: 499, message_limit: 10, features: ["One", "Two"] },
      { "x-superadmin-token": saToken }
    );
    assert.equal(created.res.status, 200, JSON.stringify(created.body));
    planId = created.body.plan.id;
    const pub = await json("/api/plans");
    assert.equal(pub.res.status, 200);
    const row = pub.body.find((p) => p.id === planId);
    assert.ok(row);
    assert.deepEqual(row.features, ["One", "Two"]);

    await send("PUT", `/api/superadmin/plans/${planId}`, { is_public: false }, { "x-superadmin-token": saToken });
    const hidden = await json("/api/plans");
    assert.equal(hidden.body.some((p) => p.id === planId), false);
  });

  it("creates an organization whose admin only sees its own data", async () => {
    const created = await post(
      "/api/superadmin/orgs",
      { name: `Org ${stamp}`, adminUsername: orgAdminUser, adminPassword: orgAdminPass, planId },
      { "x-superadmin-token": saToken }
    );
    assert.equal(created.res.status, 200, JSON.stringify(created.body));
    orgId = created.body.org.id;

    const login = await post("/api/login", { role: "admin", identifier: orgAdminUser, password: orgAdminPass });
    assert.equal(login.res.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.orgId, orgId);
    orgAdminToken = login.body.token;

    const groups = await json("/api/groups", { headers: { "x-auth-token": orgAdminToken } });
    assert.equal(groups.res.status, 200);
    assert.deepEqual(groups.body, []);

    const agents = await json("/api/agents", { headers: { "x-auth-token": orgAdminToken } });
    assert.deepEqual(agents.body, []);

    const addGroup = await post(
      "/api/groups",
      { code: groupCode, times: ["1PM"] },
      { "x-auth-token": orgAdminToken }
    );
    assert.equal(addGroup.res.status, 200, JSON.stringify(addGroup.body));

    const defaultGroups = await json("/api/groups", { headers: { "x-auth-token": defaultAdminToken } });
    assert.equal(defaultGroups.body.some((g) => g.code === groupCode), false);

    const anyDefault = (defaultGroups.body || [])[0];
    if (anyDefault) {
      const crossStats = await json(`/api/dashboard/groups/${anyDefault.code}/stats`, {
        headers: { "x-auth-token": orgAdminToken },
      });
      assert.equal(crossStats.res.status, 403);
      const crossDelete = await send("DELETE", `/api/groups/${anyDefault.code}`, undefined, {
        "x-auth-token": orgAdminToken,
      });
      assert.equal(crossDelete.res.status, 404);
    }

    const crossOwn = await json(`/api/dashboard/groups/${groupCode}/stats`, {
      headers: { "x-auth-token": defaultAdminToken },
    });
    assert.equal(crossOwn.res.status, 403);
  });

  it("reports plan usage to the tenant admin", async () => {
    const plan = await json("/api/org/plan", { headers: { "x-auth-token": orgAdminToken } });
    assert.equal(plan.res.status, 200);
    assert.equal(plan.body.plan.id, planId);
    assert.equal(plan.body.plan.message_limit, 10);
    assert.equal(typeof plan.body.usage.messages_month, "number");
    assert.equal(plan.body.usage.groups, 1);
  });

  it("lets super admin open the org admin panel via impersonation", async () => {
    const imp = await post(`/api/superadmin/orgs/${orgId}/impersonate`, {}, { "x-superadmin-token": saToken });
    assert.equal(imp.res.status, 200);
    const token = imp.body.token;

    const me = await json("/api/me", { headers: { "x-auth-token": token } });
    assert.equal(me.body.role, "admin");
    assert.equal(me.body.impersonating, true);
    assert.equal(me.body.orgId, orgId);

    const groups = await json("/api/groups", { headers: { "x-auth-token": token } });
    assert.deepEqual(
      groups.body.map((g) => g.code),
      [groupCode]
    );

    const pw = await post(
      "/api/settings/password",
      { currentPassword: orgAdminPass, newPassword: "hijack" },
      { "x-auth-token": token }
    );
    assert.equal(pw.res.status, 403);

    const sa = await json("/api/superadmin/orgs", { headers: { "x-superadmin-token": token } });
    assert.equal(sa.res.status, 401);

    await post("/api/impersonation/exit", {}, { "x-auth-token": token });
    const after = await json("/api/me", { headers: { "x-auth-token": token } });
    assert.equal(after.res.status, 401);
  });

  it("shows org usage on the super admin overview", async () => {
    const ov = await json("/api/superadmin/overview", { headers: { "x-superadmin-token": saToken } });
    assert.equal(ov.res.status, 200);
    assert.equal(typeof ov.body.overview.messages_total, "number");
    const row = ov.body.orgs.find((o) => o.id === orgId);
    assert.ok(row);
    assert.equal(row.groups, 1);
    assert.equal(row.plan_id, planId);
  });

  it("blocks a disabled organization's admin", async () => {
    const off = await send(
      "PATCH",
      `/api/superadmin/orgs/${orgId}`,
      { status: "disabled" },
      { "x-superadmin-token": saToken }
    );
    assert.equal(off.res.status, 200);
    const blocked = await json("/api/groups", { headers: { "x-auth-token": orgAdminToken } });
    assert.equal(blocked.res.status, 403);
    const login = await post("/api/login", { role: "admin", identifier: orgAdminUser, password: orgAdminPass });
    assert.equal(login.res.status, 403);
  });

  it("refuses to delete the default organization", async () => {
    const res = await send("DELETE", "/api/superadmin/orgs/1", undefined, { "x-superadmin-token": saToken });
    assert.equal(res.res.status, 400);
  });

  it("rotates super admin password and invalidates the previous token", async () => {
    const wrong = await post(
      "/api/superadmin/password",
      { currentPassword: "wrong", newPassword: "new-sa-pass-999" },
      { "x-superadmin-token": saToken }
    );
    assert.equal(wrong.res.status, 400);

    const oldToken = saToken;
    const rotated = await post(
      "/api/superadmin/password",
      { currentPassword: SA_PASS, newPassword: "temp-rotated-sa-pass" },
      { "x-superadmin-token": saToken }
    );
    assert.equal(rotated.res.status, 200, JSON.stringify(rotated.body));
    assert.ok(rotated.body.token);
    saToken = rotated.body.token;

    try {
      const stale = await json("/api/superadmin/me", { headers: { "x-superadmin-token": oldToken } });
      assert.equal(stale.res.status, 401);

      const fresh = await json("/api/superadmin/me", { headers: { "x-superadmin-token": saToken } });
      assert.equal(fresh.res.status, 200);
    } finally {
      const restored = await post(
        "/api/superadmin/password",
        { currentPassword: "temp-rotated-sa-pass", newPassword: SA_PASS },
        { "x-superadmin-token": saToken }
      );
      assert.equal(restored.res.status, 200);
      saToken = restored.body.token;
    }
  });
});
