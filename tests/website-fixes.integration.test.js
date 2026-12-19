const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const PUBLIC = path.join(__dirname, "..", "public");

async function json(urlPath, options = {}) {
  const res = await fetch(BASE + urlPath, options);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { res, body, text };
}

async function adminLogin() {
  return json("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "admin", identifier: "admin", password: "admin123" }),
  });
}

describe("group slots page shell assets", () => {
  it("index.html references absolute /style.css and /app.js", () => {
    const html = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8");
    assert.match(html, /href=["']\/style\.css["']/);
    assert.match(html, /src=["']\/app\.js["']/);
    assert.doesNotMatch(html, /href=["']style\.css["']/);
    assert.doesNotMatch(html, /src=["']app\.js["']/);
  });

  it("GET /group/:code/slots returns HTML with absolute static asset paths", async () => {
    const res = await fetch(BASE + "/group/BA1406/slots");
    assert.equal(res.status, 200, "Start the local server on port 3000");
    const html = await res.text();
    assert.match(html, /href=["']\/style\.css["']/);
    assert.match(html, /src=["']\/app\.js["']/);
    const css = await fetch(BASE + "/style.css");
    assert.equal(css.status, 200);
    const js = await fetch(BASE + "/app.js");
    assert.equal(js.status, 200);
  });
});

describe("Add Group time vs agent checkbox scoping", () => {
  it("time checkboxes live under #addGroupTimeCheckboxes", () => {
    const html = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8");
    assert.match(html, /id=["']addGroupTimeCheckboxes["']/);
    const block = html.split('id="addGroupTimeCheckboxes"')[1] || "";
    assert.match(block, /value=["']1PM["']/);
    assert.match(block, /value=["']3PM["']/);
  });

  it("addGroup() reads times only from #addGroupTimeCheckboxes", () => {
    const appJs = fs.readFileSync(path.join(PUBLIC, "app.js"), "utf8");
    const addGroupFn = appJs.match(/async function addGroup\(\)[\s\S]*?(?=\nasync function |\nfunction [a-zA-Z])/);
    assert.ok(addGroupFn, "addGroup function should exist");
    const body = addGroupFn[0];
    assert.match(body, /#addGroupTimeCheckboxes/);
    assert.doesNotMatch(body, /#tab-groups input\[type=checkbox\]/);
    assert.match(body, /#addGroupAgentCheckboxes/);
  });
});

describe("dashboard multi-slot sessions", () => {
  let token;
  let groupCode;
  const db = require("../db");
  const { todayIndia } = require("../time");

  before(async () => {
    const login = await adminLogin();
    assert.equal(login.res.status, 200, "Start the local server on port 3000");
    token = login.body.token;
    groupCode = "T" + String(Date.now()).slice(-6);
    await json("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": token },
      body: JSON.stringify({ code: groupCode, times: ["1PM", "3PM"], agentIds: [] }),
    });
    const date = todayIndia();
    const id1 = await db.createSession(groupCode, "1PM", "9111111111", date);
    await db.endSession(id1, null);
    await db.createSession(groupCode, "3PM", "9222222222", date);
  });

  after(async () => {
    if (!token || !groupCode) return;
    await json(`/api/groups/${groupCode}`, {
      method: "DELETE",
      headers: { "x-auth-token": token },
    });
  });

  it("returns the running session as primary and other slots in other_sessions", async () => {
    const { res, body } = await json("/api/dashboard/sessions", {
      headers: { "x-auth-token": token },
    });
    assert.equal(res.status, 200);
    const row = body.find((g) => g.group_code === groupCode);
    assert.ok(row, "dashboard should include the test group");
    assert.equal(row.slot, "3PM");
    assert.ok(["started", "receiving"].includes(row.status));
    assert.ok(Array.isArray(row.other_sessions));
    assert.equal(row.other_sessions.length, 1);
    assert.equal(row.other_sessions[0].slot, "1PM");
    assert.equal(row.other_sessions[0].status, "excel_ready");
  });

  it("analytics slotProgress marks the group done at 1PM and live at 3PM", async () => {
    const { res, body } = await json("/api/dashboard/analytics?days=7", {
      headers: { "x-auth-token": token },
    });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(body.slotProgress));
    const one = body.slotProgress.find((s) => s.slot === "1PM");
    const three = body.slotProgress.find((s) => s.slot === "3PM");
    assert.ok(one && three, "slotProgress should include 1PM and 3PM");
    assert.ok(!one.pendingCodes.includes(groupCode));
    assert.ok(!one.liveCodes.includes(groupCode));
    assert.ok(three.liveCodes.includes(groupCode));
    assert.ok(Number.isInteger(body.nowHour));
  });

  it("analytics slotGrid has a row for the test group with live 3PM and done 1PM", async () => {
    const { res, body } = await json("/api/dashboard/analytics?days=7", {
      headers: { "x-auth-token": token },
    });
    assert.equal(res.status, 200);
    assert.ok(body.slotGrid && Array.isArray(body.slotGrid.rows));
    const row = body.slotGrid.rows.find((r) => r.code === groupCode);
    assert.ok(row, "grid should include the test group");
    assert.equal(row.cells["1PM"].state, "done");
    assert.equal(row.cells["3PM"].state, "live");
    assert.equal(typeof body.slotGrid.totalMessages, "number");
  });
});
