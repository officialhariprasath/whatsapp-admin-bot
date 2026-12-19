const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const TEST_AGENT_PHONE = "9000000099";
const TEST_AGENT_PASSWORD = "agent-pass-99";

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

async function adminLogin(password = "admin123") {
  return json("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "admin", identifier: "admin", password }),
  });
}

describe("admin login hardening", () => {
  it("rejects wrong admin password", async () => {
    const { res, body } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: "admin", password: "wrong-pass" }),
    });
    assert.equal(res.status, 401);
    assert.equal(body.success, undefined);
  });

  it("rejects empty admin password", async () => {
    const { res } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: "admin", password: "" }),
    });
    assert.equal(res.status, 400);
  });

  it("rejects missing login body password", async () => {
    const { res } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: "admin" }),
    });
    assert.equal(res.status, 400);
  });

  it("logs in admin and does not return the password as the token", async () => {
    const { res, body } = await adminLogin();
    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.role, "admin");
    assert.ok(body.token);
    assert.notEqual(body.token, "admin123");
    assert.ok(String(body.token).length >= 32);
  });

  it("rejects using the raw admin password as the API token", async () => {
    const { res } = await json("/api/groups", {
      headers: { "x-auth-token": "admin123" },
    });
    assert.equal(res.status, 401);
  });

  it("rejects using the raw admin password as a query token", async () => {
    const { res } = await json("/api/groups?token=admin123");
    assert.equal(res.status, 401);
  });

  it("accepts the random admin session token", async () => {
    const login = await adminLogin();
    const { res, body } = await json("/api/me", {
      headers: { "x-auth-token": login.body.token },
    });
    assert.equal(res.status, 200);
    assert.equal(body.role, "admin");
  });

  it("accepts the admin session token in the query string", async () => {
    const login = await adminLogin();
    const { res, body } = await json(`/api/me?token=${encodeURIComponent(login.body.token)}`);
    assert.equal(res.status, 200);
    assert.equal(body.role, "admin");
  });

  it("rejects missing token", async () => {
    const { res } = await json("/api/groups");
    assert.equal(res.status, 401);
  });

  it("rejects a random fake token", async () => {
    const { res } = await json("/api/groups", {
      headers: { "x-auth-token": "a".repeat(64) },
    });
    assert.equal(res.status, 401);
  });

  it("invalidates the previous admin session after a new login", async () => {
    const first = await adminLogin();
    const second = await adminLogin();
    assert.notEqual(first.body.token, second.body.token);
    const old = await json("/api/me", { headers: { "x-auth-token": first.body.token } });
    const current = await json("/api/me", { headers: { "x-auth-token": second.body.token } });
    assert.equal(old.res.status, 401);
    assert.equal(current.res.status, 200);
  });
});

describe("admin password change", () => {
  let token;

  before(async () => {
    const login = await adminLogin();
    token = login.body.token;
  });

  after(async () => {
    const login = await adminLogin("temp-admin-99");
    if (login.res.status === 200) {
      await json("/api/settings/password", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-auth-token": login.body.token,
        },
        body: JSON.stringify({ currentPassword: "temp-admin-99", newPassword: "admin123" }),
      });
    } else {
      const fallback = await adminLogin("admin123");
      token = fallback.body?.token;
    }
  });

  it("rejects a wrong current password", async () => {
    const { res } = await json("/api/settings/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": token },
      body: JSON.stringify({ currentPassword: "nope", newPassword: "temp-admin-99" }),
    });
    assert.equal(res.status, 400);
  });

  it("rejects a short new password", async () => {
    const { res } = await json("/api/settings/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": token },
      body: JSON.stringify({ currentPassword: "admin123", newPassword: "abc" }),
    });
    assert.equal(res.status, 400);
  });

  it("changes password, returns a new session token, and blocks the old password", async () => {
    const changed = await json("/api/settings/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": token },
      body: JSON.stringify({ currentPassword: "admin123", newPassword: "temp-admin-99" }),
    });
    assert.equal(changed.res.status, 200);
    assert.ok(changed.body.token);
    assert.notEqual(changed.body.token, "temp-admin-99");
    assert.notEqual(changed.body.token, token);

    const oldToken = await json("/api/me", { headers: { "x-auth-token": token } });
    assert.equal(oldToken.res.status, 401);

    const oldPasswordLogin = await adminLogin("admin123");
    assert.equal(oldPasswordLogin.res.status, 401);

    const newPasswordLogin = await adminLogin("temp-admin-99");
    assert.equal(newPasswordLogin.res.status, 200);
    token = newPasswordLogin.body.token;
  });
});

describe("agent login still works", () => {
  let adminToken;
  let createdAgentId;

  before(async () => {
    const login = await adminLogin();
    adminToken = login.body.token;
    const created = await json("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        phone: TEST_AGENT_PHONE,
        username: "agent99",
        password: TEST_AGENT_PASSWORD,
      }),
    });
    createdAgentId = created.body?.agent?.id;
  });

  after(async () => {
    if (createdAgentId) {
      await json(`/api/agents/${createdAgentId}`, {
        method: "DELETE",
        headers: { "x-auth-token": adminToken },
      });
    }
  });

  it("rejects unknown agent phone", async () => {
    const { res } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "agent", phone: "9000000000", password: "xxxx" }),
    });
    assert.equal(res.status, 401);
  });

  it("rejects agent login with no phone", async () => {
    const { res } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "agent", password: "xxxx" }),
    });
    assert.equal(res.status, 400);
  });

  it("rejects agent login with no password", async () => {
    const { res } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "agent", phone: TEST_AGENT_PHONE }),
    });
    assert.equal(res.status, 400);
  });

  it("logs in with the saved 10-digit phone", async () => {
    const { res, body } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "agent",
        phone: TEST_AGENT_PHONE,
        password: TEST_AGENT_PASSWORD,
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(body.role, "agent");
    assert.ok(body.token);
    assert.notEqual(body.token, TEST_AGENT_PASSWORD);
  });

  it("logs in when the phone includes 91", async () => {
    const { res, body } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "agent",
        phone: "91" + TEST_AGENT_PHONE,
        password: TEST_AGENT_PASSWORD,
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(body.role, "agent");
  });

  it("logs in with a formatted +91 phone", async () => {
    const { res } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "agent",
        phone: "+91 90000 00099",
        password: TEST_AGENT_PASSWORD,
      }),
    });
    assert.equal(res.status, 200);
  });

  it("rejects a wrong agent password even with 91 prefix", async () => {
    const { res } = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "agent",
        phone: "91" + TEST_AGENT_PHONE,
        password: "wrong-pass",
      }),
    });
    assert.equal(res.status, 401);
  });

  it("blocks creating a duplicate agent with 91 prefix", async () => {
    const { res, body } = await json("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        phone: "91" + TEST_AGENT_PHONE,
        username: "agent99b",
        password: "another1",
      }),
    });
    assert.equal(res.status, 400);
    assert.match(String(body.error || ""), /already exists/i);
  });

  it("does not let an agent token act as admin", async () => {
    const login = await json("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "agent",
        phone: TEST_AGENT_PHONE,
        password: TEST_AGENT_PASSWORD,
      }),
    });
    const { res } = await json("/api/agents", {
      headers: { "x-auth-token": login.body.token },
    });
    assert.equal(res.status, 403);
  });
});
