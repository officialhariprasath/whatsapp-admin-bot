const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";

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

async function adminLogin() {
  return json("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "admin", identifier: "admin", password: "admin123" }),
  });
}

describe("managers role and ACL", () => {
  let adminToken;
  let agentToken;
  let managerToken;
  let agentId;
  let managerId;
  const groupCode = "MGRTEST01";
  const agentUser = "agent_mgr_acl_" + Date.now();
  const managerUser = "mgr_acl_" + Date.now();
  const agentPhone = "9000009" + String(Date.now()).slice(-3);
  const managerPhone = "9000008" + String(Date.now()).slice(-3);

  before(async () => {
    const login = await adminLogin();
    assert.equal(login.res.status, 200);
    adminToken = login.body.token;

    const agent = await json("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        username: agentUser,
        phone: agentPhone,
        password: "agent-pass-99",
      }),
    });
    assert.equal(agent.res.status, 200, JSON.stringify(agent.body));
    agentId = agent.body.agent.id;

    const manager = await json("/api/managers", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        username: managerUser,
        phone: managerPhone,
        password: "manager-pass-99",
      }),
    });
    assert.equal(manager.res.status, 200, JSON.stringify(manager.body));
    managerId = manager.body.manager.id;

    const group = await json("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        code: groupCode,
        times: ["1PM", "3PM"],
        agentIds: [agentId],
        managerIds: [managerId],
      }),
    });
    assert.equal(group.res.status, 200, JSON.stringify(group.body));

    const agentLogin = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "agent",
        identifier: agentUser,
        password: "agent-pass-99",
      }),
    });
    assert.equal(agentLogin.res.status, 200);
    agentToken = agentLogin.body.token;

    const managerLogin = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "manager",
        identifier: managerUser,
        password: "manager-pass-99",
      }),
    });
    assert.equal(managerLogin.res.status, 200);
    managerToken = managerLogin.body.token;
  });

  after(async () => {
    const refreshed = await adminLogin();
    adminToken = refreshed.body?.token || adminToken;
    await json(`/api/groups/${groupCode}`, {
      method: "DELETE",
      headers: { "x-auth-token": adminToken },
    });
    if (agentId) {
      await json(`/api/agents/${agentId}`, {
        method: "DELETE",
        headers: { "x-auth-token": adminToken },
      });
    }
    if (managerId) {
      await json(`/api/managers/${managerId}`, {
        method: "DELETE",
        headers: { "x-auth-token": adminToken },
      });
    }
    await json("/api/settings/permissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ managers_can_edit_groups: false }),
    });
  });

  it("lists manager_ids on groups for admin", async () => {
    const { res, body } = await json("/api/groups", {
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(res.status, 200);
    const g = body.find((x) => x.code === groupCode);
    assert.ok(g);
    assert.ok(g.manager_ids.includes(managerId));
    assert.ok(g.agent_ids.includes(agentId));
  });

  it("scopes manager groups to assigned only", async () => {
    const { res, body } = await json("/api/groups", {
      headers: { "x-auth-token": managerToken },
    });
    assert.equal(res.status, 200);
    assert.ok(body.some((g) => g.code === groupCode));
  });

  it("denies agent Excel download", async () => {
    const { res, body } = await json("/api/download/999999", {
      headers: { "x-auth-token": agentToken },
    });
    assert.equal(res.status, 403);
    assert.match(String(body.error || ""), /Excel|not available|Forbidden/i);
  });

  it("allows manager Excel download path (404 when missing file)", async () => {
    const { res } = await json("/api/download/999999", {
      headers: { "x-auth-token": managerToken },
    });
    assert.notEqual(res.status, 403);
    assert.ok([404, 500].includes(res.status));
  });

  it("denies agent bill upload", async () => {
    const form = new FormData();
    form.append(
      "bill",
      new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }),
      "x.jpg"
    );
    const res = await fetch(BASE + "/api/sessions/999999/bill", {
      method: "POST",
      headers: { "x-auth-token": agentToken },
      body: form,
    });
    assert.equal(res.status, 403);
  });

  it("gates manager group edit behind settings toggle", async () => {
    await json("/api/settings/permissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ managers_can_edit_groups: false }),
    });
    const blocked = await json(`/api/groups/${groupCode}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": managerToken },
      body: JSON.stringify({ newCode: groupCode, times: ["1PM"], agentIds: [agentId] }),
    });
    assert.equal(blocked.res.status, 403);

    await json("/api/settings/permissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ managers_can_edit_groups: true }),
    });
    const allowed = await json(`/api/groups/${groupCode}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": managerToken },
      body: JSON.stringify({ newCode: groupCode, times: ["1PM", "6PM"], agentIds: [agentId] }),
    });
    assert.equal(allowed.res.status, 200, JSON.stringify(allowed.body));
  });

  it("exposes permissions matrix", async () => {
    const { res, body } = await json("/api/settings/permissions", {
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(res.status, 200);
    assert.equal(body.matrix.excel_download.agent, false);
    assert.equal(body.matrix.excel_download.manager, true);
    assert.equal(body.matrix.bill_upload.agent, false);
    assert.equal(body.matrix.bill_upload.manager, true);
  });

  it("returns dashboard analytics for manager", async () => {
    const { res, body } = await json("/api/dashboard/analytics?days=7", {
      headers: { "x-auth-token": managerToken },
    });
    assert.equal(res.status, 200);
    assert.equal(body.mix, undefined);
    assert.ok(Array.isArray(body.slotProgress));
    assert.ok(Array.isArray(body.series));
    assert.ok(Array.isArray(body.byGroup));
  });
});
