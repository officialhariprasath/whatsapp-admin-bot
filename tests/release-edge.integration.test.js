// Cross-feature edge cases for rates, roles, permissions, assignments and the new pages.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const XLSX = require("xlsx");
const db = require("../db");
const { hashPassword } = require("../auth");
const { PERMISSION_KEYS, defaultRolePermissions } = require("../permissions");
const { TICKET_KEYS, DEFAULT_RATE_CONFIG } = require("../kl-engine");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const BROWSER = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = JSON.stringify;

async function api(url, token, method = "GET", body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { "x-auth-token": token } : {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let data = {};
  try { data = JSON.parse(buffer.toString("utf8")); } catch {}
  return { status: res.status, body: data, buffer, text: buffer.toString("utf8") };
}
function makeBill(rows) {
  const wb = XLSX.readFile(path.join(__dirname, "..", "template_excel", "lottery_output.xlsm"), { bookVBA: true });
  wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet([["SI.NO", "Input", "Confidence", "board", "no", "price", "set"],
    ...rows.map((r, i) => [i + 1, `${r.board} ${r.no}`, 0.9, r.board, r.no, r.price, r.set])]);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
}

describe("release edge cases across rates, roles, assignments and pages", () => {
  const stamp = Date.now(), sfx = String(stamp).slice(-6);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const G1 = `RX1_${sfx}`, G2 = `RX2_${sfx}`, G3 = `RX3_${sfx}`;
  const PW = `rx-${stamp}-pw`;
  const MISSING = 2000000000;
  let org, adm, mgr, agt, a, m, n = 0, slotN = 0;
  const phone = () => `910000${sfx.slice(-2)}${String(++n).padStart(4, "0")}`;
  const login = async (u, password = PW) => (await api("/api/login", "", "POST", { identifier: u, password })).body.token;
  const mk = async (kind, name, extra = {}) => {
    const r = await api(`/api/${kind}`, adm, "POST", { username: `rx${name}_${sfx}`, phone: phone(), password: PW, ...extra });
    assert.equal(r.status, 200, r.text);
    return r.body[kind.slice(0, -1)];
  };
  const group = async (c) => (await api("/api/groups", adm)).body.find((g) => g.code === c);
  const perms = async (permissions) => assert.equal((await api("/api/settings/permissions", adm, "POST", { permissions })).status, 200);
  const rates = (g, body, t = adm) => api(`/api/groups/${g}/rates`, t, body ? "PUT" : "GET", body);
  const reset = (g) => api(`/api/groups/${g}/rates`, adm, "DELETE");
  const members = (g, body, t = adm) => api(`/api/groups/${g}/members`, t, "PATCH", body);
  const approve = (sid, i, row, extra = {}, t = adm) => api(`/api/sessions/${sid}/validation/${i}`, t, "PUT", { rows: [row], ...extra });
  const bill = async (sid, t = adm) => (await api(`/api/sessions/${sid}/final-bill`, t)).body;
  const result = (slot, r = "1950") => api("/api/slot-results", adm, "PUT", { date, slot, result: r });
  const ROW = { board: "A", no: "9", price: 12, set: 10 };
  async function session(g, rows = [ROW], slot = `RX${++slotN}`) {
    const sid = await db.createSession(g, slot, phone(), date);
    await db.endSession(sid, null);
    const fd = new FormData();
    fd.append("file", new Blob([makeBill(rows)]), "b.xlsm");
    const up = await fetch(`${BASE}/api/sessions/${sid}/model-excel?force=1`, { method: "POST", headers: { "x-auth-token": adm }, body: fd });
    assert.equal(up.status, 200, await up.text());
    return { sid, slot };
  }
  async function generated(g, rows = [ROW], r = "1950") {
    const s = await session(g, rows);
    for (const [i, row] of rows.entries()) assert.equal((await approve(s.sid, i + 1, row)).status, 200);
    assert.equal((await result(s.slot, r)).status, 200);
    return s;
  }

  before(async () => {
    await db.initTables();
    org = (await db.createOrganization({ name: `RX_${stamp}`, slug: `rx-${stamp}` })).id;
    await db.createTenantAdmin(org, `rxadm_${sfx}`, "", hashPassword(PW));
    adm = await login(`rxadm_${sfx}`);
    a = []; m = [];
    for (let i = 0; i < 3; i++) a.push(await mk("agents", `a${i}`));
    for (let i = 0; i < 2; i++) m.push(await mk("managers", `m${i}`));
    for (const [code, agentIds, managerIds] of [[G1, [a[0].id], [m[0].id]], [G2, [], []], [G3, [], []]])
      assert.equal((await api("/api/groups", adm, "POST", { code, times: ["1PM", "3PM", "6PM", "8PM"], agentIds, managerIds })).status, 200);
    mgr = await login(m[0].username); agt = await login(a[0].username);
  });
  after(async () => { if (org) await db.deleteOrganization(org); await db.pool.end(); });

  describe("access control", () => {
    const adminOnly = () => [
      ["GET", "/api/roles"], ["POST", "/api/roles", { name: "Nope role" }], ["PATCH", `/api/roles/${MISSING}`, { name: "Nope role" }], ["DELETE", `/api/roles/${MISSING}`],
      ["PUT", `/api/managers/${m[0].id}/role`, { roleId: null }], ["POST", "/api/settings/permissions", { permissions: {} }],
      ["GET", "/api/settings/rates"], ["PUT", "/api/settings/rates", { rates: { "1D": 1 } }], ["DELETE", `/api/settings/rates/${G1}`],
      ["PATCH", `/api/agents/${a[0].id}/groups`, { add: [G2] }], ["PATCH", `/api/managers/${m[0].id}/groups`, { add: [G2] }],
      ["GET", `/api/agents/${a[0].id}`], ["GET", `/api/managers/${m[0].id}`], ["GET", "/api/managers"],
      ["GET", "/api/parseflow/summary"], ["PUT", "/api/settings/parseflow", { apiKey: "x" }], ["DELETE", "/api/settings/parseflow"],
      ["GET", "/api/monitor/status"], ["POST", "/api/monitor/connect"], ["POST", "/api/monitor/pair", { phone: "1" }], ["POST", "/api/monitor/logout"],
      ["GET", `/api/reports/kl-summary?date=${date}`], ["DELETE", `/api/groups/${G1}`],
    ];
    it("every new route refuses anonymous and forged tokens", async () => {
      const all = [...adminOnly(), ["GET", `/api/groups/${G1}/rates`], ["PUT", `/api/groups/${G1}/rates`, { rates: { "1D": 1 } }],
        ["DELETE", `/api/groups/${G1}/rates`], ["PATCH", `/api/groups/${G1}/members`, { agents: { add: [a[1].id] } }], ["GET", "/api/settings/permissions"]];
      for (const [method, url, body] of all) for (const t of ["", "forged-token"]) assert.equal((await api(url, t, method, body)).status, 401, `${method} ${url}`);
    });
    it("admin-only routes stay closed to managers, agents and custom roles holding every permission", async () => {
      const all = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true]));
      const role = (await api("/api/roles", adm, "POST", { name: "Everything", permissions: all })).body.role;
      await perms({ manager: all, agent: { ...all, edit_groups: false } });
      for (const t of [mgr, agt]) for (const [method, url, body] of adminOnly()) assert.equal((await api(url, t, method, body)).status, 403, `${method} ${url}`);
      await api(`/api/managers/${m[0].id}/role`, adm, "PUT", { roleId: role.id });
      for (const [method, url, body] of adminOnly()) assert.equal((await api(url, mgr, method, body)).status, 403, `custom ${method} ${url}`);
      assert.equal((await members(G1, { managers: { add: [m[1].id] } }, mgr)).status, 403);
      assert.equal((await api(`/api/groups/${G1}`, mgr, "PUT", { newCode: `${G1}Z`, times: ["1PM"] })).status, 403);
      await api(`/api/managers/${m[0].id}/role`, adm, "PUT", { roleId: null });
      assert.equal((await api(`/api/roles/${role.id}`, adm, "DELETE")).status, 200);
      await perms(defaultRolePermissions());
    });
    it("responses never include password hashes", async () => {
      const role = (await api("/api/roles", adm, "POST", { name: "Hash check" })).body.role;
      const r = await api(`/api/managers/${m[1].id}/role`, adm, "PUT", { roleId: role.id });
      const t = await login(m[1].username);
      const bodies = [r, ...await Promise.all(["/api/agents", "/api/managers", `/api/agents/${a[0].id}`, `/api/managers/${m[1].id}`, "/api/roles", "/api/settings/permissions", "/api/groups"].map((u) => api(u, adm))), await api("/api/me", t)];
      for (const b of bodies) { assert.equal(b.status, 200); assert.ok(!/password|\$2[aby]\$/.test(b.text), b.text.slice(0, 200)); }
      assert.equal((await api("/api/me", t)).body.customPermissions, undefined);
      await api(`/api/managers/${m[1].id}/role`, adm, "PUT", { roleId: null });
      await api(`/api/roles/${role.id}`, adm, "DELETE");
    });
  });

  describe("permissions and roles", () => {
    it("each toggle reaches /api/me independently for both roles", async () => {
      for (const [role, t] of [["manager", mgr], ["agent", agt]]) {
        const d = defaultRolePermissions()[role];
        for (const k of PERMISSION_KEYS) {
          if (role === "agent" && k === "edit_groups") continue;
          await perms({ [role]: { [k]: !d[k] } });
          assert.deepEqual((await api("/api/me", t)).body.permissions, { ...d, [k]: !d[k] }, `${role}.${k}`);
          await perms({ [role]: { [k]: d[k] } });
        }
      }
    });
    it("concurrent toggles of different permissions all persist", async () => {
      const keys = ["excel_download", "model_upload", "validate", "slot_results", "final_bill"];
      await Promise.all(keys.map((k) => perms({ manager: { [k]: false } })));
      const p = (await api("/api/settings/permissions", adm)).body.permissions.manager;
      for (const k of keys) assert.equal(p[k], false, k);
      await perms(defaultRolePermissions());
    });
    it("rejects hostile permission payloads", async () => {
      for (const b of ['{"permissions":{"__proto__":{"validate":true}}}', '{"permissions":{"manager":{"__proto__":true}}}', { permissions: null }, { permissions: { manager: null } },
        { permissions: { manager: { validate: 1 } } }, { permissions: { manager: { validate: true }, agent: { validate: "no" } } }, { permissions: { admin: { validate: false } } }])
        assert.equal((await api("/api/settings/permissions", adm, "POST", b)).status, 400, q(b));
      assert.deepEqual((await api("/api/settings/permissions", adm)).body.permissions, defaultRolePermissions());
    });
    it("validates role names and ids at the boundaries", async () => {
      for (const name of ["x", "x".repeat(41), "---", "Super-Admin", "M A N A G E R", "a\u0000b", "a\nb", "😀😀", ["ab"], {}])
        assert.equal((await api("/api/roles", adm, "POST", { name })).status, 400, q(name));
      for (const name of ["தமிழ் பங்கு", "R&D (night)_1.0-x", "y".repeat(40)]) {
        const r = await api("/api/roles", adm, "POST", { name });
        assert.equal(r.status, 200, name);
        assert.equal((await api(`/api/roles/${r.body.role.id}`, adm, "DELETE")).status, 200);
      }
      for (const id of ["0", "-1", "1.5", "2147483648", "1e3"]) {
        assert.equal((await api(`/api/roles/${id}`, adm, "DELETE")).status, 400, id);
        assert.equal((await api(`/api/managers/${id}/role`, adm, "PUT", { roleId: null })).status, 400, id);
      }
      for (const roleId of [0, -2, [], {}, true, ""]) assert.equal((await api(`/api/managers/${m[0].id}/role`, adm, "PUT", { roleId })).status, 400, q(roleId));
      assert.equal((await api(`/api/managers/${MISSING}/role`, adm, "PUT", { roleId: null })).status, 404);
    });
    it("a role with nothing granted blocks every billing route; deleting its user frees the role", async () => {
      const none = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, false]));
      const role = (await api("/api/roles", adm, "POST", { name: "Nothing", permissions: none })).body.role;
      const u = await mk("managers", "none", { roleId: role.id });
      await members(G1, { managers: { add: [u.id] } });
      const t = await login(u.username);
      const { sid, slot } = await generated(G1);
      for (const [method, url, body] of [["GET", `/api/download/${sid}`], ["GET", `/api/report/group/${G1}`], ["GET", `/api/sessions/${sid}/validation`],
        ["GET", `/api/sessions/${sid}/final-bill`], ["GET", `/api/sessions/${sid}/validated-excel`], ["GET", `/api/sessions/${sid}/bill/view`],
        ["DELETE", `/api/sessions/${sid}/bill`], ["PUT", "/api/slot-results", { date, slot, result: "1111" }], ["GET", `/api/groups/${G1}/rates`]])
        assert.equal((await api(url, t, method, body)).status, 403, url);
      assert.equal((await api(`/api/roles/${role.id}`, adm, "DELETE")).status, 409);
      assert.equal((await api(`/api/managers/${u.id}`, adm, "DELETE")).status, 200);
      assert.equal((await api("/api/me", t)).status, 401);
      assert.deepEqual((await group(G1)).manager_ids, [m[0].id]);
      assert.equal((await api(`/api/roles/${role.id}`, adm, "DELETE")).status, 200);
    });
  });

  describe("rates", () => {
    it("accepts boundary values and rejects everything outside them", async () => {
      for (const [v, want] of [[0, 0], [1000000, 1000000], ["12.5", 12.5], [" 7 ", 7], [".5", 0.5], [1.1234567, 1.123457]]) {
        const r = await rates(G2, { rates: { "1D": v } });
        assert.equal(r.status, 200, q(v));
        assert.equal(r.body.effective.rates["1D"], want);
      }
      assert.equal((await rates(G2, { prizes: { "1D": { win: 1000000000 } } })).status, 200);
      await reset(G2);
      for (const v of [1000000.01, -0.01, "1e3", "0x10", "Infinity", "NaN", "1,000", "١٢", {}, "9".repeat(40)])
        assert.equal((await rates(G2, { rates: { "1D": v } })).status, 400, q(v));
      for (const b of [{ prizes: { "1D": { win: 1000000001 } } }, { prizes: { "1D": { maxPrice: 1000001 } } }, { prizes: { "1D": { fullWin: 5 } } },
        { prizes: { "1D": null } }, { prizes: { "1D": {} } }, { rates: {} }, { prizes: [] }, { prizes: { "3D_10": { maxPrice: 20 } } }])
        assert.equal((await rates(G2, b)).status, 400, q(b));
      assert.equal((await rates(G2)).body.overrideCount, 0);
    });
    it("every ticket rate and prize can be overridden in one save", async () => {
      const body = { rates: Object.fromEntries(TICKET_KEYS.map((k, i) => [k, 100 + i])), prizes: {} };
      let count = TICKET_KEYS.length;
      for (const [b, p] of Object.entries(DEFAULT_RATE_CONFIG.prizes)) for (const [k, v] of Object.entries(p)) {
        if (/Price$/.test(k)) continue;
        (body.prizes[b] ||= {})[k] = v + 1; count++;
      }
      const r = await rates(G2, body);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.overrideCount, count);
      assert.deepEqual(r.body.overrides, body);
      await reset(G2);
    });
    it("prices on the exact edges of a range count and just outside do not", async () => {
      await rates(G2, { rates: { "1D": 10 }, prizes: { "1D": { minPrice: 11, maxPrice: 11, win: 7 } } });
      const rows = [10.99, 11, 11.01].map((price) => ({ board: "A", no: "9", price, set: 2 }));
      const { sid } = await generated(G2, rows);
      const b = await bill(sid);
      assert.equal(b.skippedRows, 2);
      assert.deepEqual(b.report.subTotal, { qty: 2, tRate: 20, prize: 14, balance: 6 });
      await reset(G2);
    });
    it("zero rates and prizes produce a zero bill", async () => {
      await rates(G2, { rates: { "1D": 0 }, prizes: { "1D": { win: 0 } } });
      const { sid } = await generated(G2);
      assert.deepEqual((await bill(sid)).report.subTotal, { qty: 10, tRate: 0, prize: 0, balance: 0 });
      await reset(G2);
    });
    it("custom 3D and 4D prizes reach the bill and the workbook", async () => {
      const p3 = DEFAULT_RATE_CONFIG.prizes["3D_10"], p4 = DEFAULT_RATE_CONFIG.prizes["4D_100"];
      const win4 = Object.keys(p4).find((k) => !/Price$/.test(k));
      await rates(G2, { rates: { "3D_10": 5, "4D_100": 50 }, prizes: { "3D_10": { fullWin: 1111 }, "4D_100": { [win4]: 2222 } } });
      const { sid, slot } = await generated(G2, [{ board: "ABC", no: "234", price: p3.maxPrice, set: 2 }, { board: "DABC", no: "1234", price: p4.minPrice, set: 1 }], "1234");
      const b = await bill(sid);
      assert.deepEqual(b.report.subTotal, { qty: 3, tRate: 60, prize: 4444, balance: -4384 });
      const f = XLSX.read((await api(`/api/sessions/${sid}/validated-excel`, adm)).buffer).Sheets.Final_Output;
      assert.deepEqual([f.M22.v, f.N22.v, f.O22.v], [60, 4444, -4384]);
      assert.equal((await api(`/api/reports/kl-summary?date=${date}&slot=${slot}`, adm)).body.overall.prize, 4444);
      await reset(G2);
    });
    it("returning to the original values clears the outdated flag; confirmed repricing applies", async () => {
      const { sid } = await generated(G2);
      await rates(G2, { rates: { "1D": 20 } });
      assert.equal((await bill(sid)).ratesOutdated, true);
      await reset(G2);
      assert.equal((await bill(sid)).ratesOutdated, false);
      await rates(G2, { rates: { "1D": 20 } });
      assert.equal((await approve(sid, 1, ROW, { confirmReprice: true })).status, 200);
      assert.equal((await bill(sid)).report.subTotal.tRate, 200);
      await reset(G2);
    });
    it("a recreated group does not inherit a deleted group's rates", async () => {
      const g = `RXD_${sfx}`;
      await api("/api/groups", adm, "POST", { code: g, times: ["1PM"] });
      await rates(g, { rates: { "1D": 3 } });
      await api(`/api/groups/${g}`, adm, "DELETE");
      assert.ok(!(await api("/api/settings/rates", adm)).body.groupOverrides.some((o) => o.group_code === g));
      await api("/api/groups", adm, "POST", { code: g, times: ["1PM"] });
      assert.equal((await rates(g)).body.overrideCount, 0);
      await api(`/api/groups/${g}`, adm, "DELETE");
    });
    it("losing an assignment immediately removes rate access", async () => {
      await perms({ agent: { edit_group_rates: true } });
      await members(G3, { agents: { add: [a[0].id] } });
      assert.equal((await rates(G3, { rates: { "1D": 9 } }, agt)).status, 200);
      await members(G3, { agents: { remove: [a[0].id] } });
      assert.equal((await rates(G3, { rates: { "1D": 1 } }, agt)).status, 403);
      assert.equal((await rates(G3)).body.effective.rates["1D"], 9);
      await reset(G3);
      await perms(defaultRolePermissions());
    });
  });

  describe("assignments and people", () => {
    it("deleting people and groups leaves no dangling assignments", async () => {
      const x = await mk("agents", "gone");
      const g = `RXG_${sfx}`;
      await api("/api/groups", adm, "POST", { code: g, times: ["1PM"], agentIds: [x.id, a[1].id], managerIds: [m[1].id] });
      await api(`/api/agents/${x.id}`, adm, "DELETE");
      assert.deepEqual((await group(g)).agent_ids, [a[1].id]);
      assert.equal((await members(g, { agents: { add: [x.id] } })).status, 404);
      await api(`/api/groups/${g}`, adm, "DELETE");
      assert.deepEqual((await api(`/api/agents/${a[1].id}`, adm)).body.groups, []);
      assert.deepEqual((await api(`/api/managers/${m[1].id}`, adm)).body.groups, []);
    });
    it("renaming keeps assignments and later edits use the new name", async () => {
      const g = `RXR_${sfx}`, h = `RXS_${sfx}`;
      await api("/api/groups", adm, "POST", { code: g, times: ["1PM"], agentIds: [a[1].id] });
      assert.equal((await api(`/api/groups/${g}`, adm, "PUT", { newCode: h, times: ["1PM"] })).status, 200);
      assert.equal((await members(g, { agents: { add: [a[2].id] } })).status, 404);
      assert.deepEqual((await api(`/api/agents/${a[1].id}/groups`, adm, "PATCH", { remove: [h] })).body.groups, []);
      await api(`/api/groups/${h}`, adm, "DELETE");
    });
    it("rejects bad ids and dates on the people pages", async () => {
      for (const [k, id] of [["agents", a[0].id], ["managers", m[0].id]]) {
        for (const bad of ["abc", "0", "-5", "99999999999"]) assert.equal((await api(`/api/${k}/${bad}`, adm)).status, 400, bad);
        assert.equal((await api(`/api/${k}/${MISSING}`, adm)).status, 404);
        for (const d of ["2026-02-30", "x", "2026-1-1"]) assert.equal((await api(`/api/${k}/${id}?date=${d}`, adm)).status, 400, d);
        assert.equal((await api(`/api/${k}/${id}?date=2000-01-01`, adm)).status, 200);
        assert.equal((await api(`/api/${k}/${id}/groups`, adm, "PATCH", { add: ["A".repeat(41)] })).status, 400);
        assert.equal((await api(`/api/${k}/${MISSING}/groups`, adm, "PATCH", { add: [G1] })).status, 404);
      }
    });
    it("racing adds and removes from both sides stay consistent", async () => {
      const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => {
        const id = a[1 + (i % 2)].id, op = i % 3 ? "add" : "remove";
        return i % 4 < 2 ? members(G3, { agents: { [op]: [id] } }) : api(`/api/agents/${id}/groups`, adm, "PATCH", { [op]: [G3] });
      }));
      assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join());
      const ids = (await group(G3)).agent_ids;
      assert.equal(new Set(ids).size, ids.length);
      for (const x of a.slice(1)) assert.equal((await api(`/api/agents/${x.id}`, adm)).body.groups.some((g) => g.code === G3), ids.includes(x.id));
      await members(G3, { agents: { remove: [a[1].id, a[2].id] } });
    });
    it("a password reset replaces the old password", async () => {
      assert.equal((await api(`/api/agents/${a[2].id}/reset-password`, adm, "POST", { newPassword: "abc" })).status, 400);
      assert.equal((await api(`/api/agents/${a[2].id}/reset-password`, adm, "POST", { newPassword: PW + "2" })).status, 200);
      assert.equal(await login(a[2].username), undefined);
      assert.ok(await login(a[2].username, PW + "2"));
    });
  });

  describe("integrations and static files", () => {
    it("ParseFlow rejects malformed keys and never echoes one", async () => {
      const s = await api("/api/parseflow/summary", adm);
      assert.equal(s.status, 200);
      for (const apiKey of [undefined, "", 5, "sk_live_abc", "pf_live_", { a: 1 }]) assert.equal((await api("/api/settings/parseflow", adm, "PUT", { apiKey })).status, 400, q(apiKey));
      assert.ok(!/pf_(live|test)_[A-Za-z0-9]{16,}/.test(s.text));
    });
    it("Message Monitor is closed to other organisations", async () => {
      for (const [method, r] of [["GET", "status"], ["POST", "connect"], ["POST", "pair"], ["POST", "cancel"], ["POST", "logout"], ["POST", "groups/refresh"]]) {
        const res = await api(`/api/monitor/${r}`, adm, method);
        assert.equal(res.status, 403, r);
        assert.equal(res.body.code, "MONITOR_UNAVAILABLE");
      }
    });
    it("every precached asset and page route is served, and server files are not", async () => {
      const sw = (await api("/sw.js")).text;
      const assets = [...sw.slice(0, sw.indexOf("];")).matchAll(/"(\/[^"]*)"/g)].map((x) => x[1]);
      assert.ok(assets.includes("/assign-ui.js") && assets.includes("/people-ui.js"));
      for (const u of [...assets, `/group/${G1}/members`, `/agent/${a[0].id}`, `/agent/${a[0].id}/groups`, `/manager/${m[0].id}`, `/manager/${m[0].id}/groups`])
        assert.equal((await api(u)).status, 200, u);
      for (const u of ["/.env", "/db.js", "/index.js", "/package.json", "/message-monitor/package.json", "/message-monitor/session/bridge.key", "/.deepgenie/project.json", `/agent/1/other`])
        assert.equal((await api(u)).status, 404, u);
    });
  });

  describe("browser sweep", { skip: !BROWSER || typeof WebSocket === "undefined" ? "needs Chrome/Edge and Node 22+" : false }, () => {
    let proc, dir, ws, seq = 0;
    const pending = new Map(), errors = [], serverErrors = [];
    const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
    async function js(expr) {
      const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    }
    async function until(expr, ms = 8000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { try { if (await js(expr)) return; } catch {} await sleep(100); }
      assert.fail(`timed out waiting for ${expr}`);
    }
    const viewport = (width, height) => cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    const settle = async () => { await sleep(150); await until("window.__busy === 0"); await sleep(150); };
    async function go(p, token, role) {
      await cdp("Page.navigate", { url: BASE + "/privacy.html" });
      await until(`location.pathname === "/privacy.html" && document.readyState === "complete"`);
      if (token) await js(`localStorage.clear(); localStorage.setItem("authToken", ${q(token)}); localStorage.setItem("userRole", ${q(role)})`);
      await cdp("Page.navigate", { url: BASE + p });
      await until(`location.pathname !== "/privacy.html" && document.readyState === "complete" && !document.getElementById("appSplash")`, 15000);
      await settle();
    }
    const fits = (what) => js("document.documentElement.scrollWidth <= innerWidth + 1").then((v) => assert.ok(v, `${what} scrolls sideways`));
    const visible = (s) => `[...document.querySelectorAll(${q(s)})].filter((e) => e.getClientRects().length)`;

    before(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-e2e-"));
      proc = spawn(BROWSER, ["--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: "ignore" });
      let port;
      for (let i = 0; i < 100 && !port; i++) { await sleep(100); try { port = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch {} }
      ws = new WebSocket((await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page").webSocketDebuggerUrl);
      await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
      ws.onmessage = (e) => {
        const d = JSON.parse(e.data);
        if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); }
        if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
        if (d.method === "Page.javascriptDialogOpening") cdp("Page.handleJavaScriptDialog", { accept: true });
        if (d.method === "Network.responseReceived" && d.params.response.status >= 500 && d.params.response.url.startsWith(BASE)) serverErrors.push(d.params.response.url);
      };
      for (const x of ["Page", "Runtime", "Network"]) await cdp(`${x}.enable`);
      await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `window.__busy = 0; const f = window.fetch; window.fetch = (...a) => { __busy++; return f(...a).finally(() => __busy--); }; window.confirm = () => true;` });
    });
    after(async () => { try { ws?.close(); proc?.kill(); } catch {} await sleep(500); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

    for (const [role, home, tok] of [["admin", "/", () => adm], ["manager", "/manager.html", () => mgr], ["agent", "/agent.html", () => agt]]) {
      it(`${role}: every tab and settings panel opens on desktop and mobile`, async () => {
        for (const [w, h] of [[1366, 768], [375, 740]]) {
          await viewport(w, h);
          await go(home, tok(), role);
          const tabs = await js(`[...document.querySelectorAll(".sidebar a[data-tab]")].filter((e) => getComputedStyle(e).display !== "none").map((e) => e.dataset.tab)`);
          assert.ok(tabs.length >= 4, tabs.join());
          for (const t of tabs) {
            await js(`document.querySelector('.sidebar a[data-tab="${t}"]').click()`);
            await settle();
            assert.ok(await js(`document.querySelector('.sidebar a[data-tab="${t}"]').classList.contains("active")`), `${role} ${t}`);
            await fits(`${role} ${t} @${w}`);
            if (t === "settings") for (const p of await js(`${visible("[data-settings-panel]")}.map((e) => e.dataset.settingsPanel)`)) {
              await js(`document.querySelector('[data-settings-panel="${p}"]').click()`);
              await settle();
              await fits(`${role} settings/${p} @${w}`);
            }
          }
        }
      });
    }
    it("hostile search text is shown as plain text", async () => {
      await viewport(1366, 768);
      const evil = `<img src=x onerror="window.__pwned=1">`;
      for (const [p, s] of [[`/group/${G1}/members`, "[data-assign-search]"], [`/agent/${a[0].id}/groups`, "[data-assign-search]"]]) {
        await go(p, adm, "admin");
        await until(`${visible(s)}.length`);
        await js(`(i => { i.focus(); i.value = ${q(evil)}; i.dispatchEvent(new Event("input", { bubbles: true })); })(${visible(s)}[0])`);
        await sleep(300);
        assert.equal(await js(`!!window.__pwned || !!document.querySelector('img[src="x"]')`), false, p);
      }
      await go("/", adm, "admin");
      for (const k of ["agents", "managers"]) {
        await js(`document.querySelector('.sidebar a[data-tab="${k}"]').click()`);
        await settle();
        await js(`(i => { i.value = ${q(evil)}; i.dispatchEvent(new Event("input", { bubbles: true })); })(document.getElementById("${k}Search"))`);
        await sleep(300);
        assert.equal(await js(`!!window.__pwned || !!document.querySelector('img[src="x"]')`), false, k);
      }
    });
    it("odd deep links fall back safely and signed-out visitors go to login", async () => {
      for (const p of [`/manager/${MISSING}`, `/agent/${MISSING}/groups`, "/group/NO_SUCH_GROUP/members"]) {
        await go(p, adm, "admin");
        await until(`location.pathname === "/"`);
      }
      for (const p of ["/agent/abc", "/group/%3Cimg%20src=x%20onerror=window.__pwned=1%3E/members"]) {
        await go(p, adm, "admin");
        assert.equal(await js(`${visible("#page-person, #page-group-slots")}.length + (window.__pwned ? 1 : 0)`), 0, p);
        assert.ok(await js(`${visible("#tab-dashboard, #tab-groups")}.length`), p);
      }
      await js("localStorage.clear()");
      await cdp("Page.navigate", { url: `${BASE}/group/${G1}/rates` });
      await until(`location.pathname.includes("login")`, 15000);
    });
    it("signs in through the login form", async () => {
      await go("/login.html");
      const signIn = (tab, u, pw) => js(`(g => { g("tab${tab}Btn").click(); g("${tab.toLowerCase()}Identifier").value = ${q(u)}; g("${tab.toLowerCase()}Password").value = ${q(pw)};
        document.querySelector('[onclick="do${tab}Login()"]').click(); })((id) => document.getElementById(id))`);
      await signIn("Manager", m[0].username, "wrong-password");
      await settle();
      assert.equal(await js("location.pathname"), "/login.html");
      await signIn("Manager", m[0].username, PW);
      await until(`location.pathname === "/manager.html"`, 15000);
      await js("localStorage.clear()");
      await go("/login.html");
      await signIn("Agent", a[0].username, PW);
      await until(`location.pathname === "/agent.html"`, 15000);
    });
    it("raised no script or server errors", () => { assert.deepEqual(errors, []); assert.deepEqual(serverErrors, []); });
  });
});
