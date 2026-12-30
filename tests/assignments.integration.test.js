const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const { hashPassword } = require("../auth");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
async function api(url, token, method = "GET", body) {
  const res = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", "x-auth-token": token || "" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

describe("group assignments API", () => {
  const stamp = Date.now(), sfx = String(stamp).slice(-6);
  const hash = hashPassword("assign-pass-1");
  const G1 = `AS1_${sfx}`, G2 = `AS2_${sfx}`, G3 = `AS3_${sfx}`, GX = `ASX_${sfx}`;
  let org, org2, adm, adm2, mgr, agt, a, m, xa, xm, n = 0;
  const phone = () => `8${sfx}${String(++n).padStart(3, "0")}`;
  const login = async (u) => (await api("/api/login", "", "POST", { identifier: u, password: "assign-pass-1" })).body.token;
  const mkA = (i, o = org) => db.createAgent(phone(), hash, `asa${i}_${sfx}`, o);
  const mkM = (i, o = org) => db.createManager(phone(), hash, `asm${i}_${sfx}`, o);
  const members = (code, body, t = adm) => api(`/api/groups/${code}/members`, t, "PATCH", body);
  const groupsOf = (kind, id, body, t = adm) => api(`/api/${kind}/${id}/groups`, t, "PATCH", body);
  const group = async (code) => (await api("/api/groups", adm)).body.find((g) => g.code === code);
  const sorted = (x) => [...x].sort();
  const perms = (p) => api("/api/settings/permissions", adm, "POST", { permissions: { manager: p } });

  before(async () => {
    await db.initTables();
    org = (await db.createOrganization({ name: `AS_${stamp}`, slug: `as-${stamp}` })).id;
    org2 = (await db.createOrganization({ name: `AS2_${stamp}`, slug: `as2-${stamp}` })).id;
    await db.createTenantAdmin(org, `asadm_${sfx}`, "", hash);
    await db.createTenantAdmin(org2, `asadm2_${sfx}`, "", hash);
    adm = await login(`asadm_${sfx}`); adm2 = await login(`asadm2_${sfx}`);
    a = []; for (let i = 0; i < 6; i++) a.push((await mkA(i)).id);
    m = []; for (let i = 0; i < 3; i++) m.push((await mkM(i)).id);
    xa = (await mkA(9, org2)).id; xm = (await mkM(9, org2)).id;
    await db.addGroup(G1, ["1PM"], [a[0]], [m[0]], org);
    await db.addGroup(G2, ["3PM"], [], [], org);
    await db.addGroup(G3, ["8PM"], [a[1]], [], org);
    await db.addGroup(GX, ["8PM"], [xa], [xm], org2);
    mgr = await login(`asm0_${sfx}`); agt = await login(`asa0_${sfx}`);
  });
  after(async () => { for (const o of [org, org2]) if (o) await db.deleteOrganization(o); await db.pool.end(); });

  it("adds and removes members of a group", async () => {
    const r = await members(G1, { agents: { add: [a[1], a[2], a[2]], remove: [] }, managers: { add: [m[1]] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.agent_ids, [a[0], a[1], a[2]]);
    assert.deepEqual(r.body.manager_ids, [m[0], m[1]]);
    const r2 = await members(G1, { agents: { add: [a[1]], remove: [a[2], a[5]] }, managers: { remove: [m[1]] } });
    assert.deepEqual(r2.body.agent_ids, [a[0], a[1]]);
    assert.deepEqual((await group(G1)).manager_ids, [m[0]]);
    assert.deepEqual((await group(G1)).times, ["1PM"]);
    assert.deepEqual((await group(G3)).agent_ids, [a[1]]);
  });

  it("adds and removes groups of an agent or manager", async () => {
    const r = await groupsOf("agents", a[3], { add: [G1, G2.toLowerCase(), G3] });
    assert.equal(r.status, 200);
    assert.deepEqual(sorted(r.body.groups), [G1, G2, G3]);
    assert.deepEqual(sorted((await groupsOf("agents", a[3], { remove: [G1, G3] })).body.groups), [G2]);
    assert.deepEqual((await api(`/api/agents/${a[3]}`, adm)).body.groups.map((g) => g.code), [G2]);
    assert.deepEqual(sorted((await groupsOf("managers", m[2], { add: [G2, G3] })).body.groups), [G2, G3]);
    assert.deepEqual((await groupsOf("managers", m[2], { remove: [G2, G3] })).body.groups, []);
  });

  it("rejects malformed input", async () => {
    for (const b of [{}, { agents: [] }, { agents: { add: "1" } }, { agents: { add: ["x"] } }, { agents: { add: [1.5] } }, { agents: { add: [-1] } },
      { agents: { add: [99999999999] } }, { agents: { add: [{}] } }, { agents: { add: [a[1]], remove: [a[1]] } }, { agents: { add: Array(5001).fill(1) } }, { agents: null }, { agents: { removed: [1] } }, { agents: {}, manager: { remove: [1] } }])
      assert.equal((await members(G1, b)).status, 400, JSON.stringify(b).slice(0, 60));
    for (const b of [{}, { add: "G" }, { add: [5] }, { add: ["a b"] }, { add: [G1], remove: [G1] }, { add: ["x\0"] }, { add: [G1], removed: [G2] }])
      assert.equal((await groupsOf("agents", a[1], b)).status, 400, JSON.stringify(b));
    assert.equal((await groupsOf("agents", "abc", { add: [G1] })).status, 400);
    assert.equal((await members("bad%20code", { agents: { add: [a[1]] } })).status, 404);
  });

  it("applies all or nothing and stays inside the organisation", async () => {
    const before = await group(G2);
    assert.equal((await members(G2, { agents: { add: [a[4]] }, managers: { add: [xm] } })).status, 404);
    assert.equal((await members(G2, { agents: { add: [xa] } })).status, 404);
    assert.deepEqual(await group(G2), before);
    assert.equal((await members(GX, { agents: { add: [a[4]] } })).status, 404);
    assert.equal((await members(G1, { agents: { add: [xa] } }, adm2)).status, 404);
    assert.equal((await groupsOf("agents", xa, { add: [G1] })).status, 404);
    assert.equal((await groupsOf("managers", xm, { remove: [GX] })).status, 404);
    assert.equal((await groupsOf("agents", a[4], { add: [G1, GX] })).status, 404);
    assert.equal((await groupsOf("agents", a[4], { add: [G1, "NOPE_NOPE"] })).status, 404);
    assert.deepEqual(await db.getGroupsForAgent(a[4]), []);
    assert.equal((await groupsOf("agents", a[4], { remove: ["NOPE_NOPE"] })).status, 404);
    assert.equal((await groupsOf("agents", a[4], { remove: [GX] })).status, 404);
    assert.deepEqual((await db.getGroupsForAgent(xa)).map((g) => g.code), [GX]);
  });

  it("enforces permissions", async () => {
    const add = { agents: { add: [a[5]] } };
    assert.equal((await members(G1, add, "")).status, 401);
    assert.equal((await members(G1, add, agt)).status, 403);
    assert.equal((await members(G1, add, mgr)).status, 403);
    for (const t of [agt, mgr]) {
      assert.equal((await groupsOf("agents", a[0], { add: [G2] }, t)).status, 403);
      assert.equal((await groupsOf("managers", m[0], { add: [G2] }, t)).status, 403);
    }
    for (const t of [agt, mgr]) assert.equal((await api(`/api/groups/${G1}`, t, "PUT", { newCode: G1, times: ["1PM"], members: add })).status, 403);
    assert.equal((await api(`/api/groups/${G1}`, adm, "PUT", { newCode: G1, times: ["1PM"], agentIds: [], members: add })).status, 400);
    await perms({ edit_groups: true });
    assert.equal((await members(G1, add, mgr)).status, 200);
    assert.equal((await members(G1, { agents: { remove: [a[5]] } }, mgr)).status, 200);
    assert.equal((await members(G2, add, mgr)).status, 403);
    assert.equal((await members(GX, add, mgr)).status, 403);
    assert.equal((await members(G1, { managers: { add: [m[1]] } }, mgr)).status, 403);
    assert.equal((await members(G1, { ...add, managers: { remove: [m[0]] } }, mgr)).status, 403);
    assert.equal((await groupsOf("managers", m[0], { add: [G2] }, mgr)).status, 403);
    const role = (await api("/api/roles", adm, "POST", { name: "Viewer", permissions: { edit_groups: false } })).body.role;
    await api(`/api/managers/${m[0]}/role`, adm, "PUT", { roleId: role.id });
    assert.equal((await members(G1, add, mgr)).status, 403);
    await api(`/api/managers/${m[0]}/role`, adm, "PUT", { roleId: null });
    await perms({ edit_groups: false });
  });

  it("removing access takes effect immediately", async () => {
    assert.equal((await api("/api/groups", agt)).body.length, 1);
    await groupsOf("agents", a[0], { remove: [G1] });
    assert.equal((await api("/api/groups", agt)).body.length, 0);
    assert.equal((await api(`/api/dashboard/groups/${G1}/slot-detail`, agt)).status, 403);
  });

  it("concurrent edits all survive", async () => {
    await db.setGroupAgents(G3, []);
    const rs = await Promise.all([
      ...a.slice(0, 4).map((id) => members(G3, { agents: { add: [id] } })),
      ...a.slice(4).map((id) => groupsOf("agents", id, { add: [G3] })),
    ]);
    assert.ok(rs.every((r) => r.status === 200));
    assert.deepEqual((await group(G3)).agent_ids, a);
  });

  it("editing a group applies only the membership changes", async () => {
    await db.setGroupAgents(G2, [a[0], a[1]]);
    const r = await api(`/api/groups/${G2}`, adm, "PUT", { newCode: G2, times: ["3PM", "6PM"], members: { agents: { add: [a[2]], remove: [a[0]] }, managers: { add: [m[1]] } } });
    assert.equal(r.status, 200);
    let g = await group(G2);
    assert.deepEqual([g.times, g.agent_ids, g.manager_ids], [["3PM", "6PM"], [a[1], a[2]], [m[1]]]);
    const bad = await api(`/api/groups/${G2}`, adm, "PUT", { newCode: G2, times: ["1PM"], members: { agents: { add: [xa] } } });
    assert.equal(bad.status, 404);
    assert.deepEqual((await group(G2)).times, ["3PM", "6PM"]);
    const ren = `${G2}R`;
    assert.equal((await api(`/api/groups/${G2}`, adm, "PUT", { newCode: ren, times: ["3PM"], members: { agents: { remove: [a[1]] } } })).status, 200);
    g = await group(ren);
    assert.deepEqual(g.agent_ids, [a[2]]);
    await perms({ edit_groups: true });
    assert.equal((await api(`/api/groups/${ren}`, mgr, "PUT", { newCode: ren, times: ["3PM"], members: { agents: { add: [a[0]] } } })).status, 403);
    await members(ren, { managers: { add: [m[0]] } });
    assert.equal((await api(`/api/groups/${ren}`, mgr, "PUT", { newCode: ren, times: ["3PM"], members: { managers: { add: [m[2]] } } })).status, 403);
    assert.equal((await api(`/api/groups/${ren}`, mgr, "PUT", { newCode: ren, times: ["3PM"], members: { agents: { add: [a[0]] } } })).status, 200);
    assert.deepEqual((await group(ren)).agent_ids, [a[0], a[2]]);
  });
});
