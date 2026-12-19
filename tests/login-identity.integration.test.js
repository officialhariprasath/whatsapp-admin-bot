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

async function adminLogin(identifier = "admin", password = "admin123") {
  return json("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "admin", identifier, password }),
  });
}

describe("username or phone login", () => {
  it("logs in admin with username", async () => {
    const { res, body } = await adminLogin("admin", "admin123");
    assert.equal(res.status, 200);
    assert.equal(body.role, "admin");
    assert.ok(body.token);
  });

  it("rejects admin login with wrong username", async () => {
    const { res } = await adminLogin("not-admin", "admin123");
    assert.equal(res.status, 401);
  });

  it("rejects admin login with no identifier", async () => {
    const { res } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", password: "admin123" }),
    });
    assert.equal(res.status, 400);
  });
});

describe("admin username and phone settings", () => {
  let adminToken;
  const adminPhone = "9000000001";

  before(async () => {
    const login = await adminLogin();
    adminToken = login.body.token;
  });

  after(async () => {
    const refreshed = await adminLogin();
    adminToken = refreshed.body?.token || adminToken;
    await json("/api/settings/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ username: "admin", phone: "" }),
    });
  });

  it("saves admin phone and lets admin log in with that phone", async () => {
    const saved = await json("/api/settings/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ username: "admin", phone: adminPhone }),
    });
    assert.equal(saved.res.status, 200);
    assert.equal(saved.body.username, "admin");
    assert.equal(saved.body.phone, adminPhone);

    const byPhone = await adminLogin(adminPhone, "admin123");
    assert.equal(byPhone.res.status, 200);
    assert.equal(byPhone.body.role, "admin");

    const by91 = await adminLogin("91" + adminPhone, "admin123");
    assert.equal(by91.res.status, 200);

    const refreshed = await adminLogin();
    adminToken = refreshed.body.token;
  });

  it("blocks an agent from changing admin identity", async () => {
    const created = await json("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        phone: "9000000078",
        username: "agent78",
        password: "agent-pass-78",
      }),
    });
    const agentId = created.body?.agent?.id;
    try {
      const login = await json("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "agent",
          identifier: "agent78",
          password: "agent-pass-78",
        }),
      });
      const blocked = await json("/api/settings/identity", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-auth-token": login.body.token },
        body: JSON.stringify({ username: "hacker", phone: "" }),
      });
      assert.equal(blocked.res.status, 403);
    } finally {
      if (agentId) {
        await json(`/api/agents/${agentId}`, {
          method: "DELETE",
          headers: { "x-auth-token": adminToken },
        });
      }
    }
  });
});

describe("agent username login and group stats", () => {
  let adminToken;
  let agentId;
  const phone = "9000000077";
  const username = "agent77";
  const password = "agent-pass-77";

  before(async () => {
    const login = await adminLogin();
    adminToken = login.body.token;
    const created = await json("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ phone, username, password }),
    });
    agentId = created.body?.agent?.id;
  });

  after(async () => {
    if (agentId) {
      await json(`/api/agents/${agentId}`, {
        method: "DELETE",
        headers: { "x-auth-token": adminToken },
      });
    }
  });

  it("creates agent with username", async () => {
    assert.ok(agentId);
    const list = await json("/api/agents", { headers: { "x-auth-token": adminToken } });
    const row = (list.body || []).find((a) => a.id === agentId);
    assert.equal(row.username, username);
  });

  it("logs in agent with username", async () => {
    const { res, body } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "agent", identifier: username, password }),
    });
    assert.equal(res.status, 200);
    assert.equal(body.role, "agent");
    assert.equal(body.username, username);
  });

  it("logs in agent with phone", async () => {
    const { res, body } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "agent", identifier: phone, password }),
    });
    assert.equal(res.status, 200);
    assert.equal(body.role, "agent");
  });

  it("logs in agent with 91 phone prefix", async () => {
    const { res } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "agent", identifier: "91" + phone, password }),
    });
    assert.equal(res.status, 200);
  });

  it("returns only assigned groups for the agent", async () => {
    const login = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "agent", identifier: username, password }),
    });
    const groups = await json("/api/groups", {
      headers: { "x-auth-token": login.body.token },
    });
    assert.equal(groups.res.status, 200);
    assert.equal(Array.isArray(groups.body), true);
    assert.equal(groups.body.some((g) => g.code === "THOMAS-030"), false);
  });

  it("rejects an agent username that matches the admin username", async () => {
    const created = await json("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        phone: "9000000079",
        username: "admin",
        password: "agent-pass-79",
      }),
    });
    assert.equal(created.res.status, 400);
    assert.match(String(created.body.error || ""), /username/i);
  });

  it("rejects changing admin username to an existing agent username", async () => {
    const blocked = await json("/api/settings/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ username: "agent77", phone: "" }),
    });
    assert.equal(blocked.res.status, 400);
    const identity = await json("/api/settings/identity", {
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(identity.body.username, "admin");
  });

  it("returns stats for an assigned group and blocks others", async () => {
    const adminGroups = await json("/api/groups", {
      headers: { "x-auth-token": adminToken },
    });
    const ba123 = (adminGroups.body || []).find((g) => g.code === "BA123");
    assert.ok(ba123, "BA123 group is required for the assigned-group stats check");
    const originalIds = ba123.agent_ids || [];
    const assignedIds = originalIds.includes(agentId) ? originalIds : [...originalIds, agentId];
    const updated = await json("/api/groups/BA123", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        newCode: "BA123",
        times: ba123.times,
        agentIds: assignedIds,
      }),
    });
    assert.equal(updated.res.status, 200);

    try {
      const login = await json("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "agent", identifier: username, password }),
      });
      const ok = await json("/api/dashboard/groups/BA123/stats", {
        headers: { "x-auth-token": login.body.token },
      });
      assert.equal(ok.res.status, 200);
      assert.equal(ok.body.code, "BA123");
      assert.equal(typeof ok.body.totalSessions, "number");
      assert.equal(typeof ok.body.totalMessages, "number");

      const groups = await json("/api/groups", {
        headers: { "x-auth-token": login.body.token },
      });
      assert.equal(groups.body.some((g) => g.code === "BA123"), true);
      assert.equal(groups.body.some((g) => g.code === "THOMAS-030"), false);

      const blocked = await json("/api/dashboard/groups/THOMAS-030/stats", {
        headers: { "x-auth-token": login.body.token },
      });
      assert.equal(blocked.res.status, 403);
    } finally {
      await json("/api/groups/BA123", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({
          newCode: "BA123",
          times: ba123.times,
          agentIds: originalIds,
        }),
      });
    }
  });
});
