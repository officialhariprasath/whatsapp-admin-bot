const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const XLSX = require("xlsx");
const db = require("../db");
const { hashPassword } = require("../auth");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const TEMPLATE_PATH = path.join(__dirname, "..", "template_excel", "lottery_output.xlsm");

async function api(urlPath, options = {}) {
  const res = await fetch(BASE + urlPath, options);
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return { res, status: res.status, body: await res.json() };
  const buf = Buffer.from(await res.arrayBuffer());
  return { res, status: res.status, body: buf.toString("utf8"), buffer: buf };
}
const J = (token, method, body) => ({
  method,
  headers: { "Content-Type": "application/json", "x-auth-token": token },
  body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
});
const H = (token) => ({ headers: { "x-auth-token": token } });

function makeBill(rawRows) {
  const wb = XLSX.readFile(TEMPLATE_PATH, { bookVBA: true });
  wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet([["SI.NO", "Input", "Confidence", "board", "no", "price", "set"], ...rawRows]);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
}
function upload(sid, token, buf, q = "") {
  const fd = new FormData();
  fd.append("file", new Blob([buf]), "bill.xlsm");
  return api(`/api/sessions/${sid}/model-excel?force=1${q}`, { method: "POST", headers: { "x-auth-token": token }, body: fd });
}

describe("per-group rates, frozen bills and custom roles", () => {
  const stamp = Date.now();
  const sfx = String(stamp).slice(-5);
  const date = "2026-11-10";
  const G1 = `GR_A_${sfx}`;
  const G2 = `GR_B_${sfx}`;
  const GO = `GR_O_${sfx}`;
  const ROW = { board: "A", no: "9", price: 12, set: 10 };
  const RAW = [[1, "A 9", 0.9, "A", "9", 12, 10], [2, "B 1", 0.9, "B", "1", 12, 10]];
  const ROW2 = { board: "B", no: "1", price: 12, set: 10 };
  let orgId, otherOrgId, adm, otherAdm, mgr, agt, mgrId, agtId;
  const sids = [];
  let slotN = 0;

  const login = async (identifier, password, role) => (await api("/api/login", J("", "POST", { identifier, password, role }))).body.token;
  const setDefault = (body) => api("/api/settings/rates", J(adm, "PUT", body));
  const getG = (g, t = adm) => api(`/api/groups/${g}/rates`, H(t));
  const putG = (g, body, t = adm) => api(`/api/groups/${g}/rates`, J(t, "PUT", body));
  const delG = (g, t = adm) => api(`/api/groups/${g}/rates`, J(t, "DELETE"));
  const setPerms = (permissions) => api("/api/settings/permissions", J(adm, "POST", { permissions }));
  const approve = (sid, n = 1, row = n === 1 ? ROW : ROW2, t = adm) => api(`/api/sessions/${sid}/validation/${n}`, J(t, "PUT", { rows: [row] }));
  const result = (slot, r = "1950") => api("/api/slot-results", J(adm, "PUT", { date, slot, result: r }));
  const bill = async (sid, q = "") => (await api(`/api/sessions/${sid}/final-bill${q}`, H(adm))).body;
  const rate1D = (b) => b.report.rows.find((r) => r.ticket === "1D").rate;

  async function newSession(group = G1, raw = RAW) {
    const slot = `S${++slotN}`;
    const sid = await db.createSession(group, slot, `9177${sfx}${String(slotN).padStart(2, "0")}`, date);
    sids.push(sid);
    await db.endSession(sid, null);
    const up = await upload(sid, adm, makeBill(raw));
    assert.equal(up.status, 200, JSON.stringify(up.body));
    return { sid, slot };
  }
  async function generated(group = G1) {
    const s = await newSession(group);
    await approve(s.sid, 1);
    await approve(s.sid, 2);
    await result(s.slot);
    return s;
  }
  async function resetAll() {
    await delG(G1);
    await delG(G2);
    const { DEFAULT_RATE_CONFIG } = require("../kl-engine");
    assert.equal((await setDefault(DEFAULT_RATE_CONFIG)).status, 200);
  }

  before(async () => {
    await db.initTables();
    orgId = (await db.createOrganization({ name: `GR_${stamp}`, slug: `gr-${stamp}` })).id;
    otherOrgId = (await db.createOrganization({ name: `GRO_${stamp}`, slug: `gro-${stamp}` })).id;
    await db.createTenantAdmin(orgId, `gadm_${stamp}`, "", hashPassword("gadm-pass-1"));
    await db.createTenantAdmin(otherOrgId, `goadm_${stamp}`, "", hashPassword("goadm-pass-1"));
    adm = await login(`gadm_${stamp}`, "gadm-pass-1");
    otherAdm = await login(`goadm_${stamp}`, "goadm-pass-1");
    mgrId = (await api("/api/managers", J(adm, "POST", { username: `gmgr_${stamp}`, phone: `91682${sfx}`, password: "gmgr-pass-1" }))).body.manager.id;
    agtId = (await api("/api/agents", J(adm, "POST", { username: `gagt_${stamp}`, phone: `91683${sfx}`, password: "gagt-pass-1" }))).body.agent.id;
    await api("/api/groups", J(adm, "POST", { code: G1, times: ["8PM"], managerIds: [mgrId], agentIds: [agtId] }));
    await api("/api/groups", J(adm, "POST", { code: G2, times: ["8PM"] }));
    await api("/api/groups", J(otherAdm, "POST", { code: GO, times: ["8PM"] }));
    mgr = await login(`gmgr_${stamp}`, "gmgr-pass-1");
    agt = await login(`gagt_${stamp}`, "gagt-pass-1");
  });

  after(async () => {
    for (const id of sids) {
      const row = await db.getSessionById(id);
      for (const p of [row?.model_excel_path, path.join(__dirname, "..", "uploads", "validated_excels", `validated_${id}.xlsm`)]) {
        try { if (p) fs.unlinkSync(p); } catch {}
      }
    }
    if (orgId) await db.deleteOrganization(orgId);
    if (otherOrgId) await db.deleteOrganization(otherOrgId);
    await db.pool.end();
  });

  describe("group overrides", () => {
    it("a new group follows the default", async () => {
      const r = await getG(G1);
      assert.equal(r.status, 200);
      assert.equal(r.body.groupCode, G1);
      assert.deepEqual(r.body.overrides, { rates: {}, prizes: {} });
      assert.deepEqual(r.body.effective, r.body.defaults);
      assert.equal((await getG(G1.toLowerCase())).body.groupCode, G1);
    });

    it("stores only changed values; the rest keep following the default", async () => {
      const r = await putG(G1, { rates: { "1D": 11 }, prizes: { "3D_10": { fullWin: 6000, maxPrice: 15 } } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.overrideCount, 3);
      await setDefault({ rates: { "2D": 9, "1D": 8 }, prizes: { "3D_10": { bcWin: 150 } } });
      const g = (await getG(G1)).body;
      assert.equal(g.effective.rates["1D"], 11);
      assert.equal(g.effective.rates["2D"], 9);
      assert.equal(g.effective.prizes["3D_10"].bcWin, 150);
      assert.equal(g.effective.prizes["3D_10"].fullWin, 6000);
      assert.equal((await getG(G2)).body.effective.rates["1D"], 8);
      const list = (await api("/api/settings/rates", H(adm))).body.groupOverrides;
      assert.equal(list.length, 1);
      assert.equal(list[0].overrideCount, 3);
      await resetAll();
    });

    it("clears single values and removes the row when nothing is left", async () => {
      await putG(G1, { rates: { "1D": 11 }, prizes: { "1D": { win: 90 } } });
      await putG(G1, { rates: { "1D": null } });
      assert.deepEqual((await getG(G1)).body.overrides, { rates: {}, prizes: { "1D": { win: 90 } } });
      await putG(G1, { prizes: { "1D": { win: null } } });
      assert.equal((await api("/api/settings/rates", H(adm))).body.groupOverrides.length, 0);
      await putG(G1, { rates: { "1D": 11 } });
      assert.equal((await delG(G1)).status, 200);
      assert.equal((await delG(G1)).status, 200, "reset is idempotent");
      assert.equal((await getG(G1)).body.effective.rates["1D"], 10.4);
    });

    it("rejects invalid payloads without saving anything", async () => {
      const cases = [
        { rates: { "1D": "" } }, { rates: { "1D": -5 } }, { rates: { "1D": true } }, { rates: { "1D": [3] } },
        { rates: { "1D": 1e300 } }, { rates: { XX: 1 } }, { rates: "x" }, { prizes: { "1D": { minPrice: 50 } } },
        { rates: { "2D": 5 }, prizes: { "3D_10": { maxPrice: 22 } } },
        '{"rates":{"__proto__":{"polluted":1}}}', '{"prizes":{"constructor":{"prototype":1}}}',
        "[]", '"str"', {},
      ];
      for (const c of cases) {
        const r = await putG(G1, c);
        assert.equal(r.status, 400, JSON.stringify(c));
      }
      assert.equal((await setDefault({ rates: { "1D": null } })).status, 400);
      assert.equal((await setDefault({ rates: { "1D": "" } })).status, 400);
      assert.equal((await setDefault({ groupCode: { a: 1 }, rates: { "1D": 5 } })).status, 400);
      assert.equal((await getG(G1)).body.overrideCount, 0);
      assert.equal((await getG(G1)).body.defaults.rates["1D"], 10.4);
    });

    it("refuses a default change that would break a group's ranges", async () => {
      assert.equal((await putG(G1, { prizes: { "3D_10": { maxPrice: 18 } } })).status, 200);
      const r = await setDefault({ prizes: { "3D_25": { minPrice: 15 } } });
      assert.equal(r.status, 400);
      assert.match(r.body.error, new RegExp(G1));
      assert.equal((await getG(G1)).body.defaults.prizes["3D_25"].minPrice, 20);
      await resetAll();
    });

    it("concurrent partial saves keep every change", async () => {
      const keys = ["1D", "2D", "3D_10", "3D_25", "3D_30", "3D_60", "4D_20", "4D_60"];
      const rs = await Promise.all(keys.map((k, i) => putG(G1, { rates: { [k]: 100 + i } })));
      assert.ok(rs.every((r) => r.status === 200));
      const o = (await getG(G1)).body.overrides.rates;
      keys.forEach((k, i) => assert.equal(o[k], 100 + i));
      await resetAll();
    });

    it("is isolated per organisation and handles odd codes", async () => {
      for (const call of [getG(GO), putG(GO, { rates: { "1D": 1 } }), delG(GO), getG(G1, otherAdm)]) assert.equal((await call).status, 404);
      for (const c of ["NOPE", "%00", "x".repeat(300), encodeURIComponent("' OR 1=1 --")]) {
        const r = await getG(c);
        assert.ok([400, 404].includes(r.status), `${c} -> ${r.status}`);
      }
      assert.equal((await api(`/api/groups/${G1}/rates`)).status, 401);
    });

    it("legacy overlapping ranges do not block unrelated edits", async () => {
      await db.pool.query(`UPDATE rate_configs SET prizes = jsonb_set(prizes, '{3D_10,maxPrice}', '22') WHERE org_id = $1 AND group_code IS NULL`, [orgId]);
      assert.equal((await putG(G1, { rates: { "1D": 11 } })).status, 200);
      assert.equal((await setDefault({ rates: { "2D": 9 } })).status, 200);
      assert.equal((await putG(G1, { prizes: { "3D_10": { maxPrice: 21 } } })).status, 400);
      await delG(G1);
      await resetAll();
    });

    it("legacy full-copy overrides are reduced to their differences", async () => {
      const { DEFAULT_RATE_CONFIG: C } = require("../kl-engine");
      await db.pool.query(
        "INSERT INTO rate_configs (org_id, group_code, rates, prizes, is_partial) VALUES ($1,$2,$3,$4,FALSE)",
        [orgId, G2, JSON.stringify({ ...C.rates, "1D": 7 }), JSON.stringify(C.prizes)]
      );
      await db.initTables();
      assert.deepEqual((await getG(G2)).body.overrides, { rates: { "1D": 7 }, prizes: {} });
      await resetAll();
    });
  });

  describe("frozen bills", () => {
    it("a generated bill keeps its values everywhere until re-approved", async () => {
      const { sid, slot } = await generated();
      const before = await bill(sid);
      assert.deepEqual(before.report.subTotal, { qty: 20, tRate: 208, prize: 1000, balance: -792 });
      assert.equal(before.ratesOutdated, false);
      const xl = async () => XLSX.read((await api(`/api/sessions/${sid}/validated-excel`, H(adm))).buffer).Sheets.Final_Output;
      assert.equal((await xl()).K6.v, 10.4);

      await putG(G1, { rates: { "1D": 20 }, prizes: { "1D": { win: 50 } } });
      await setDefault({ rates: { "2D": 3 } });
      const frozen = await bill(sid);
      assert.deepEqual(frozen.report, before.report);
      assert.equal(frozen.ratesOutdated, true);
      assert.equal((await xl()).K6.v, 10.4);
      const sum = (await api(`/api/reports/kl-summary?date=${date}&slot=${slot}`, H(adm))).body;
      assert.equal(sum.overall.tRate, 208);

      // correcting, deleting and re-entering the result keeps old values
      await result(slot, "1111");
      assert.deepEqual((await bill(sid)).report.subTotal, { qty: 20, tRate: 208, prize: 1000, balance: -792 });
      await api(`/api/slot-results?date=${date}&slot=${slot}`, J(adm, "DELETE"));
      await result(slot, "1950");
      assert.equal(rate1D(await bill(sid)), 10.4);
      assert.equal((await xl()).K6.v, 10.4);

      // a rejected approval changes nothing
      assert.equal((await approve(sid, 1, { ...ROW, no: "99" })).status, 400);
      assert.equal(rate1D(await bill(sid)), 10.4);

      assert.equal((await api(`/api/sessions/${sid}/validation`, H(adm))).body.ratesOutdated, true);
      const guarded = await api(`/api/sessions/${sid}/validation/1`, J(adm, "PUT", { rows: [ROW], confirmReprice: false }));
      assert.equal(guarded.status, 409);
      assert.equal(guarded.body.code, "REPRICE_CONFIRM_REQUIRED");
      assert.equal(rate1D(await bill(sid)), 10.4);
      await approve(sid, 1);
      const fresh = await bill(sid);
      assert.deepEqual(fresh.report.subTotal, { qty: 20, tRate: 400, prize: 500, balance: -100 });
      assert.equal(fresh.ratesOutdated, false);
      assert.equal((await xl()).K6.v, 20);
      assert.equal((await api(`/api/reports/kl-summary?date=${date}&slot=${slot}`, H(adm))).body.overall.tRate, 400);

      await delG(G1);
      assert.equal(rate1D(await bill(sid)), 20, "resetting the group also leaves generated bills alone");
      await upload(sid, adm, makeBill(RAW), "&mode=keep_approved");
      assert.equal(rate1D(await bill(sid)), 10.4, "re-upload regenerates");
      await resetAll();
    });

    it("uses the values current when the bill is completed, in either order", async () => {
      const a = await newSession();
      await approve(a.sid, 1);
      await approve(a.sid, 2);
      const b = await newSession();
      await result(b.slot);
      await approve(b.sid, 1);
      await putG(G1, { rates: { "1D": 15 } });
      assert.equal(rate1D(await bill(a.sid)), 15, "no result yet");
      assert.equal(rate1D(await bill(b.sid, "?preview=1")), 15, "preview");
      await result(a.slot);
      await approve(b.sid, 2);
      await putG(G1, { rates: { "1D": 16 } });
      assert.equal(rate1D(await bill(a.sid)), 15);
      assert.equal(rate1D(await bill(b.sid)), 15);
      await resetAll();
    });

    it("each group in the same slot freezes its own values; report shows Mixed", async () => {
      await putG(G1, { rates: { "1D": 12 } });
      const a = await generated(G1);
      const sid = await db.createSession(G2, a.slot, `9176${sfx}00`, date);
      sids.push(sid);
      await db.endSession(sid, null);
      await upload(sid, adm, makeBill(RAW));
      await approve(sid, 1);
      await approve(sid, 2);
      const sum = (await api(`/api/reports/kl-summary?date=${date}&slot=${a.slot}`, H(adm))).body;
      assert.equal(sum.overall.byTicket.find((t) => t.ticket === "1D").rate, "Mixed");
      assert.equal(sum.overall.tRate, 448);
      await resetAll();
    });

    it("zero-SI bills freeze too, and pre-existing bills are backfilled", async () => {
      const z = await newSession(G1, []);
      await result(z.slot);
      const g = await generated();
      await db.pool.query("DELETE FROM session_rate_snapshots WHERE session_id = $1", [g.sid]);
      await putG(G1, { rates: { "1D": 30 } });
      assert.equal(rate1D(await bill(z.sid)), 10.4);
      assert.equal(rate1D(await bill(g.sid)), 10.4);
      await db.pool.query("DELETE FROM session_rate_snapshots WHERE session_id = $1", [g.sid]);
      await db.initTables();
      const { rows } = await db.pool.query("SELECT rates FROM session_rate_snapshots WHERE session_id = $1", [g.sid]);
      assert.equal(rows[0].rates["1D"], 30);
      await resetAll();
    });

    it("racing approvals, results and rate edits always leave one consistent snapshot", async () => {
      for (let i = 0; i < 5; i++) {
        const s = await newSession();
        await approve(s.sid, 1);
        const rs = await Promise.all([approve(s.sid, 2), result(s.slot), putG(G1, { rates: { "1D": 40 + i } })]);
        assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join());
        const { rows } = await db.pool.query("SELECT rates FROM session_rate_snapshots WHERE session_id = $1", [s.sid]);
        assert.equal(rows.length, 1);
        assert.equal(rate1D(await bill(s.sid)), rows[0].rates["1D"]);
      }
      await resetAll();
    });

    it("renaming a group keeps overrides and frozen bills; snapshots stay out of session lists", async () => {
      const { sid } = await generated(G2);
      await putG(G2, { rates: { "1D": 5 } });
      const ren = `${G2}X`;
      assert.equal((await api(`/api/groups/${G2}`, J(adm, "PUT", { newCode: ren, times: ["8PM"] }))).status, 200);
      assert.equal((await getG(ren)).body.effective.rates["1D"], 5);
      assert.equal(rate1D(await bill(sid)), 10.4);
      await api(`/api/groups/${ren}`, J(adm, "PUT", { newCode: G2, times: ["8PM"] }));
      const raw = JSON.stringify((await api(`/api/sessions/raw?date=${date}`, H(adm))).body);
      assert.ok(!raw.includes("3D_Box10"));
      await resetAll();
    });

    it("reports rows whose price fits no range", async () => {
      const s = await newSession(G1, [[1, "x", 0.9, "ABC", "123", 50, 1]]);
      const v = (await api(`/api/sessions/${s.sid}/validation`, H(adm))).body;
      assert.equal(v.priceBands["3D_60"].minPrice, 51);
      assert.equal(v.priceBands["3D_60"].fullWin, undefined, "only ranges are exposed");
      const row = { board: "ABC", no: "123", price: 50, set: 1 };
      await approve(s.sid, 1, row);
      await result(s.slot, "1123");
      assert.equal((await api(`/api/sessions/${s.sid}/validation/1`, J(adm, "PUT", { rows: [row], confirmReprice: false }))).status, 200);
      assert.equal((await bill(s.sid)).skippedRows, 1);
      await putG(G1, { prizes: { "3D_60": { minPrice: 45 } } });
      await approve(s.sid, 1, row);
      const b = await bill(s.sid);
      assert.equal(b.skippedRows, 0);
      assert.equal(b.report.subTotal.prize, 30000);
      await resetAll();
    });
  });

  describe("edit_group_rates permission", () => {
    it("is off by default and scoped to assigned groups when granted", async () => {
      for (const [role, t] of [["manager", mgr], ["agent", agt]]) {
        assert.equal((await getG(G1, t)).status, 403);
        assert.equal((await putG(G1, { rates: { "1D": 1 } }, t)).status, 403);
        assert.equal((await delG(G1, t)).status, 403);
        await setPerms({ [role]: { edit_group_rates: true } });
        assert.equal((await getG(G1, t)).status, 200);
        const r = await putG(G1, { rates: { "1D": 11 } }, t);
        assert.equal(r.status, 200);
        for (const g of [G2, GO, "NOPE"]) {
          assert.equal((await getG(g, t)).status, 403);
          assert.equal((await putG(g, { rates: { "1D": 1 } }, t)).status, 403);
          assert.equal((await delG(g, t)).status, 403);
        }
        // cannot reach the organisation default, even by smuggling fields
        assert.equal((await api("/api/settings/rates", J(t, "PUT", { rates: { "1D": 1 } }))).status, 403);
        assert.equal((await api("/api/settings/rates", H(t))).status, 403);
        assert.equal((await api(`/api/settings/rates/${G1}`, J(t, "DELETE"))).status, 403);
        await putG(G1, { groupCode: G2, rates: { "2D": 2 } }, t);
        assert.equal((await getG(G2)).body.overrideCount, 0);
        assert.equal((await getG(G1)).body.defaults.rates["2D"], 10.4);
        assert.equal((await delG(G1, t)).status, 200);
        await setPerms({ [role]: { edit_group_rates: false } });
        assert.equal((await getG(G1, t)).status, 403);
      }
    });
  });

  describe("custom roles", () => {
    let roleId, staffId, staff;
    const mk = (body, t = adm) => api("/api/roles", J(t, "POST", body));
    const patch = (id, body, t = adm) => api(`/api/roles/${id}`, J(t, "PATCH", body));

    it("only admins manage roles; names are validated and unique", async () => {
      for (const t of [mgr, agt]) {
        assert.equal((await mk({ name: "Hacker" }, t)).status, 403);
        assert.equal((await api("/api/roles", H(t))).status, 403);
      }
      for (const name of ["", "admin", "<b>x</b>", 12, null]) assert.equal((await mk({ name })).status, 400);
      assert.equal((await mk({ name: "Bad", permissions: { god: true } })).status, 400);
      const r = await mk({ name: "Super Manager" });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      roleId = r.body.role.id;
      assert.equal(r.body.role.permissions.validate, true, "starts from manager permissions");
      assert.equal(r.body.role.permissions.edit_group_rates, false);
      assert.equal((await mk({ name: "super  manager" })).status, 409);
      const dup = await Promise.all([mk({ name: "Race" }), mk({ name: "RACE" })]);
      assert.deepEqual(dup.map((d) => d.status).sort(), [200, 409]);
      const other = await mk({ name: "Super Manager" }, otherAdm);
      assert.equal(other.status, 200, "same name allowed in another org");
      assert.equal((await patch(other.body.role.id, { name: "Stolen" })).status, 404);
      assert.equal((await api(`/api/roles/${other.body.role.id}`, J(adm, "DELETE"))).status, 404);
      assert.equal((await api(`/api/managers/${mgrId}/role`, J(adm, "PUT", { roleId: other.body.role.id }))).status, 404);
      assert.equal((await api("/api/managers", J(adm, "POST", { username: `gx_${stamp}`, phone: `91689${sfx}`, password: "pass-1234", roleId: other.body.role.id }))).status, 404);
      assert.equal((await patch("abc", { name: "Valid" })).status, 400);
    });

    it("a user with a custom role gets exactly that role's permissions", async () => {
      const m = await api("/api/managers", J(adm, "POST", { username: `gsm_${stamp}`, phone: `91684${sfx}`, password: "gsm-pass-1", roleId }));
      assert.equal(m.status, 200, JSON.stringify(m.body));
      staffId = m.body.manager.id;
      await api(`/api/groups/${G1}`, J(adm, "PUT", { newCode: G1, times: ["8PM"], managerIds: [mgrId, staffId] }));
      staff = await login(`gsm_${stamp}`, "gsm-pass-1", "manager");
      assert.ok(staff);
      const me = (await api("/api/me", H(staff))).body;
      assert.equal(me.role, "manager");
      assert.equal(me.customRoleName, "Super Manager");

      assert.equal((await patch(roleId, { permissions: { edit_group_rates: true, edit_groups: true, slot_results: false } })).status, 200);
      assert.equal((await putG(G1, { rates: { "1D": 11 } }, staff)).status, 200);
      assert.equal((await getG(G2, staff)).status, 403);
      assert.equal((await getG(G1, mgr)).status, 403, "plain managers unaffected");
      assert.equal((await api("/api/slot-results", J(staff, "PUT", { date, slot: "X1", result: "1234" }))).status, 403);
      assert.equal((await api(`/api/groups/${G1}`, J(staff, "PUT", { newCode: G1, times: ["8PM"] }))).status, 200);
      assert.equal((await api("/api/agents", H(staff))).status, 200);
      assert.equal((await mk({ name: "Escalate" }, staff)).status, 403);
      assert.equal((await patch(roleId, { permissions: { slot_results: true } }, staff)).status, 403);
      assert.equal((await api(`/api/managers/${staffId}/role`, J(staff, "PUT", { roleId: null }))).status, 403);

      // granting managers does not leak into the custom role
      await setPerms({ manager: { edit_groups: true } });
      await patch(roleId, { permissions: { edit_groups: false } });
      assert.equal((await api(`/api/groups/${G1}`, J(staff, "PUT", { newCode: G1, times: ["8PM"] }))).status, 403);
      assert.equal((await api("/api/agents", H(staff))).status, 403);
      assert.equal((await api("/api/agents", H(mgr))).status, 200);
      await setPerms({ manager: { edit_groups: false } });
      assert.equal((await api("/api/me", H(staff))).body.permissions.edit_group_rates, true, "manager updates keep custom roles");
      await resetAll();
    });

    it("rename, concurrent toggles, reassignment and safe deletion", async () => {
      assert.equal((await patch(roleId, { name: "Race" })).status, 409);
      assert.equal((await patch(roleId, {})).status, 400);
      assert.equal((await patch(roleId, { name: "Head Manager" })).body.role.name, "Head Manager");
      await Promise.all(["bill_upload", "bill_view", "final_bill", "validate"].map((k) => patch(roleId, { permissions: { [k]: false } })));
      const list = (await api("/api/settings/permissions", H(adm))).body.customRoles;
      const role = list.find((r) => r.id === roleId);
      assert.equal(role.userCount, 1);
      for (const k of ["bill_upload", "bill_view", "final_bill", "validate"]) assert.equal(role.permissions[k], false);
      assert.equal((await api("/api/settings/permissions", H(mgr))).body.customRoles, undefined);

      assert.equal((await api(`/api/roles/${roleId}`, J(adm, "DELETE"))).status, 409);
      assert.equal((await api(`/api/managers/${staffId}/role`, J(adm, "PUT", {}))).status, 400);
      assert.equal((await api(`/api/managers/${staffId}/role`, J(adm, "PUT", { roleId: "x" }))).status, 400);
      assert.equal((await api(`/api/managers/${staffId}/role`, J(otherAdm, "PUT", { roleId: null }))).status, 404);
      assert.equal((await api(`/api/managers/${staffId}/role`, J(adm, "PUT", { roleId: null }))).status, 200);
      const me = (await api("/api/me", H(staff))).body;
      assert.equal(me.customRoleName, null);
      assert.equal(me.permissions.validate, true);
      assert.equal((await api(`/api/roles/${roleId}`, J(adm, "DELETE"))).status, 200);
      assert.equal((await api(`/api/roles/${roleId}`, J(adm, "DELETE"))).status, 404);
    });

    it("caps the number of roles; org reset and deletion clean up", async () => {
      const existing = (await api("/api/roles", H(adm))).body.roles.length;
      for (let i = existing; i < 20; i++) assert.equal((await mk({ name: `Role ${i}` })).status, 200);
      assert.equal((await mk({ name: "One too many" })).status, 400);
      const any = (await api("/api/roles", H(adm))).body.roles[0].id;
      await api(`/api/managers/${staffId}/role`, J(adm, "PUT", { roleId: any }));
      await db.resetOrgData(orgId);
      assert.equal((await api("/api/roles", H(adm))).body.roles.length, 0);
      const o = (await api("/api/roles", H(otherAdm))).body.roles[0].id;
      assert.equal((await api("/api/managers", J(otherAdm, "POST", { username: `gom_${stamp}`, phone: `91685${sfx}`, password: "pass-1234", roleId: o }))).status, 200);
      await db.deleteOrganization(otherOrgId);
      otherOrgId = null;
    });
  });
});
