const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const XLSX = require("xlsx");
const db = require("../db");
const { hashPassword } = require("../auth");
const { PERMISSION_KEYS, defaultRolePermissions } = require("../permissions");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const TEMPLATE_PATH = path.join(__dirname, "..", "template_excel", "lottery_output.xlsm");

async function api(urlPath, options = {}) {
  const res = await fetch(BASE + urlPath, options);
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return { res, body: await res.json() };
  const buf = Buffer.from(await res.arrayBuffer());
  return { res, body: buf.toString("utf8"), buffer: buf };
}
const J = (token, method, body) => ({
  method,
  headers: { "Content-Type": "application/json", "x-auth-token": token },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const H = (token) => ({ headers: { "x-auth-token": token } });

function makeBill(rawRows) {
  const wb = XLSX.readFile(TEMPLATE_PATH, { bookVBA: true });
  wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet([
    ["SI.NO", "Input", "Confidence", "board", "no", "price", "set"],
    ...rawRows,
  ]);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
}
function upload(urlPath, token, buf, filename, field = "file", type = "") {
  const fd = new FormData();
  fd.append(field, new Blob([buf], type ? { type } : {}), filename);
  return api(urlPath, { method: "POST", headers: { "x-auth-token": token }, body: fd });
}
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

describe("role permissions: admin toggles for managers & agents enforced on every billing route", () => {
  const stamp = Date.now();
  const sfx = String(stamp).slice(-5);
  const date = "2026-12-19";
  const G1 = `PERM_A_${sfx}`;
  const G2 = `PERM_B_${sfx}`;
  let orgId;
  let otherOrgId;
  let adm;
  let otherAdm;
  let mgr;
  let agt;
  let s1;
  let s2;
  let excelPath;

  const setPerms = (token, permissions) => api("/api/settings/permissions", J(token, "POST", { permissions }));

  before(async () => {
    await db.initTables();
    const org = await db.createOrganization({ name: `Perm_${stamp}`, slug: `perm-${stamp}` });
    orgId = org.id;
    await db.createTenantAdmin(orgId, `padm_${stamp}`, "", hashPassword("padm-pass-1"));
    adm = (await api("/api/login", J("", "POST", { identifier: `padm_${stamp}`, password: "padm-pass-1" }))).body.token;
    const other = await db.createOrganization({ name: `PermO_${stamp}`, slug: `permo-${stamp}` });
    otherOrgId = other.id;
    await db.createTenantAdmin(otherOrgId, `poadm_${stamp}`, "", hashPassword("poadm-pass-1"));
    otherAdm = (await api("/api/login", J("", "POST", { identifier: `poadm_${stamp}`, password: "poadm-pass-1" }))).body.token;

    const m = await api("/api/managers", J(adm, "POST", { username: `pmgr_${stamp}`, phone: `91662${sfx}`, password: "pmgr-pass-1" }));
    const a = await api("/api/agents", J(adm, "POST", { username: `pagt_${stamp}`, phone: `91663${sfx}`, password: "pagt-pass-1" }));
    assert.equal(m.res.status, 200, JSON.stringify(m.body));
    assert.equal(a.res.status, 200, JSON.stringify(a.body));
    for (const [code, mids, aids] of [
      [G1, [m.body.manager.id], [a.body.agent.id]],
      [G2, [], []],
    ]) {
      const g = await api("/api/groups", J(adm, "POST", { code, times: ["8PM"], managerIds: mids, agentIds: aids }));
      assert.equal(g.res.status, 200, JSON.stringify(g.body));
    }
    mgr = (await api("/api/login", J("", "POST", { identifier: `pmgr_${stamp}`, password: "pmgr-pass-1" }))).body.token;
    agt = (await api("/api/login", J("", "POST", { identifier: `pagt_${stamp}`, password: "pagt-pass-1" }))).body.token;

    s1 = await db.createSession(G1, "8PM", `91664${sfx}`, date);
    s2 = await db.createSession(G2, "8PM", `91665${sfx}`, date);
    const exportsDir = path.join(__dirname, "..", "exports");
    fs.mkdirSync(exportsDir, { recursive: true });
    excelPath = path.join(exportsDir, `perm_test_${stamp}.xlsx`);
    fs.writeFileSync(excelPath, makeBill([]));
    await db.markSessionEnding(s1);
    await db.completeExport(s1, excelPath);
    await db.markSessionEnding(s2);
    await db.completeExport(s2, excelPath);
  });

  after(async () => {
    try {
      fs.unlinkSync(excelPath);
    } catch {}
    for (const id of [s1, s2]) {
      const row = id ? await db.getSessionById(id) : null;
      for (const p of [row?.bill_image_path, row?.model_excel_path, row?.validated_excel_path]) {
        try {
          if (p) fs.unlinkSync(p);
        } catch {}
      }
    }
    if (orgId) await db.deleteOrganization(orgId);
    if (otherOrgId) await db.deleteOrganization(otherOrgId);
    await db.pool.end();
  });

  it("GET /api/settings/permissions returns defaults matching previous behaviour, with labels", async () => {
    const r = await api("/api/settings/permissions", H(adm));
    assert.equal(r.res.status, 200);
    assert.deepEqual(r.body.permissions, defaultRolePermissions());
    assert.deepEqual(r.body.definitions.map((d) => d.key), PERMISSION_KEYS);
    assert.ok(r.body.definitions.every((d) => typeof d.label === "string" && d.label.length > 0));
    assert.equal(r.body.managers_can_edit_groups, false);
  });

  it("/api/me exposes the caller's effective permissions", async () => {
    const me = await api("/api/me", H(agt));
    assert.equal(me.body.permissions.final_bill, true);
    assert.equal(me.body.permissions.excel_download, false);
    const meM = await api("/api/me", H(mgr));
    assert.equal(meM.body.permissions.model_upload, true);
    const meA = await api("/api/me", H(adm));
    assert.ok(PERMISSION_KEYS.every((k) => meA.body.permissions[k] === true));
  });

  it("only admin can change permissions; invalid payloads are rejected", async () => {
    assert.equal((await setPerms(mgr, { manager: { validate: false } })).res.status, 403);
    assert.equal((await setPerms(agt, { agent: { excel_download: true } })).res.status, 403);
    assert.equal((await setPerms(adm, { owner: { validate: true } })).res.status, 400);
    assert.equal((await setPerms(adm, { manager: { delete_everything: true } })).res.status, 400);
    assert.equal((await setPerms(adm, { manager: { validate: "yes" } })).res.status, 400);
    assert.equal((await setPerms(adm, { agent: { edit_groups: true } })).res.status, 400);
    assert.equal((await setPerms(adm, ["x"])).res.status, 400);
    assert.equal((await api("/api/settings/permissions", J(adm, "POST", {}))).res.status, 400);
    const still = await api("/api/settings/permissions", H(adm));
    assert.deepEqual(still.body.permissions, defaultRolePermissions(), "rejected patches must not partially apply");
  });

  it("manager Excel download follows excel_download; admin unaffected", async () => {
    assert.equal((await api(`/api/download/${s1}`, H(mgr))).res.status, 200);
    assert.equal((await api(`/api/report/group/${G1}`, H(mgr))).res.status, 200);
    assert.equal((await setPerms(adm, { manager: { excel_download: false } })).res.status, 200);
    assert.equal((await api(`/api/download/${s1}`, H(mgr))).res.status, 403);
    assert.equal((await api(`/api/report/group/${G1}`, H(mgr))).res.status, 403);
    assert.equal((await api(`/api/report/date/${date}`, H(mgr))).res.status, 403);
    assert.equal((await api(`/api/download/${s1}`, H(adm))).res.status, 200, "admin always allowed");
    await setPerms(adm, { manager: { excel_download: true } });
    assert.equal((await api(`/api/download/${s1}`, H(mgr))).res.status, 200);
  });

  it("agent can be granted Excel download, but only for assigned groups", async () => {
    assert.equal((await api(`/api/download/${s1}`, H(agt))).res.status, 403);
    await setPerms(adm, { agent: { excel_download: true } });
    assert.equal((await api(`/api/download/${s1}`, H(agt))).res.status, 200);
    assert.equal((await api(`/api/report/group/${G2}`, H(agt))).res.status, 403, "unassigned group stays forbidden");
    await setPerms(adm, { agent: { excel_download: false } });
    assert.equal((await api(`/api/download/${s1}`, H(agt))).res.status, 403);
  });

  it("model upload + validation follow model_upload / validate for managers and agents", async () => {
    const bill = makeBill([[1, "A 9 1set", 0.9, "A", "9", 12, 1]]);
    const fname = `${s1}_${G1}_${date}_8PM_BILL.xlsm`;

    await setPerms(adm, { manager: { model_upload: false } });
    assert.equal((await upload(`/api/sessions/${s1}/model-excel`, mgr, bill, fname)).res.status, 403);
    await setPerms(adm, { manager: { model_upload: true } });

    assert.equal((await upload(`/api/sessions/${s1}/model-excel`, agt, bill, fname)).res.status, 403);
    await setPerms(adm, { agent: { model_upload: true, validate: true } });
    const up = await upload(`/api/sessions/${s1}/model-excel`, agt, bill, fname);
    assert.equal(up.res.status, 200, JSON.stringify(up.body));
    assert.equal((await upload(`/api/sessions/${s2}/model-excel?force=1`, agt, bill, fname)).res.status, 403, "unassigned group");
    assert.equal((await api(`/api/sessions/${s1}/validation`, H(agt))).res.status, 200);

    await setPerms(adm, { agent: { validate: false } });
    assert.equal((await api(`/api/sessions/${s1}/validation`, H(agt))).res.status, 403);
    assert.equal(
      (await api(`/api/sessions/${s1}/validation/1`, J(agt, "PUT", { rows: [{ board: "A", no: "9", price: 12, set: 1 }] }))).res.status,
      403
    );

    await setPerms(adm, { manager: { validate: false } });
    assert.equal((await api(`/api/sessions/${s1}/validation`, H(mgr))).res.status, 403);
    await setPerms(adm, { manager: { validate: true } });
    const v = await api(`/api/sessions/${s1}/validation/1`, J(mgr, "PUT", { rows: [{ board: "A", no: "9", price: 12, set: 1 }] }));
    assert.equal(v.res.status, 200, JSON.stringify(v.body));
    await setPerms(adm, { agent: { model_upload: false } });
  });

  it("slot results, final bill and validated Excel follow their toggles", async () => {
    const put = (t) => api("/api/slot-results", J(t, "PUT", { date, slot: "8PM", result: "1990" }));
    assert.equal((await put(agt)).res.status, 403);
    await setPerms(adm, { agent: { slot_results: true } });
    assert.equal((await put(agt)).res.status, 200);
    await setPerms(adm, { agent: { slot_results: false }, manager: { slot_results: false } });
    assert.equal((await put(mgr)).res.status, 403);
    assert.equal((await api(`/api/slot-results?date=${date}&slot=8PM`, J(mgr, "DELETE"))).res.status, 403);
    await setPerms(adm, { manager: { slot_results: true } });

    assert.equal((await api(`/api/sessions/${s1}/final-bill`, H(agt))).res.status, 200);
    await setPerms(adm, { agent: { final_bill: false } });
    assert.equal((await api(`/api/sessions/${s1}/final-bill`, H(agt))).res.status, 403);
    await setPerms(adm, { agent: { final_bill: true } });

    assert.equal((await api(`/api/sessions/${s1}/validated-excel`, H(agt))).res.status, 403);
    await setPerms(adm, { agent: { validated_excel: true } });
    assert.equal((await api(`/api/sessions/${s1}/validated-excel`, H(agt))).res.status, 200);
    await setPerms(adm, { agent: { validated_excel: false }, manager: { validated_excel: false } });
    assert.equal((await api(`/api/sessions/${s1}/validated-excel`, H(mgr))).res.status, 403);
    await setPerms(adm, { manager: { validated_excel: true } });
    await db.deleteSlotResult(orgId, date, "8PM");
  });

  it("manual bill upload / view follow bill_upload & bill_view", async () => {
    const up = (t) => upload(`/api/sessions/${s1}/bill`, t, PNG_1PX, "bill.png", "bill", "image/png");
    assert.equal((await up(agt)).res.status, 403);
    const mUp = await up(mgr);
    assert.equal(mUp.res.status, 200, JSON.stringify(mUp.body));
    assert.equal((await api(`/api/sessions/${s1}/bill/view`, H(agt))).res.status, 200);
    await setPerms(adm, { agent: { bill_view: false } });
    assert.equal((await api(`/api/sessions/${s1}/bill/view`, H(agt))).res.status, 403);
    assert.equal((await api(`/api/sessions/${s1}/bill/file`, H(agt))).res.status, 403);
    await setPerms(adm, { agent: { bill_view: true, bill_upload: true } });
    assert.equal((await up(agt)).res.status, 200);
    await setPerms(adm, { manager: { bill_upload: false } });
    assert.equal((await api(`/api/sessions/${s1}/bill`, J(mgr, "DELETE"))).res.status, 403);
    assert.equal((await up(mgr)).res.status, 403);
    await setPerms(adm, { manager: { bill_upload: true }, agent: { bill_upload: false } });
    assert.equal((await api(`/api/sessions/${s1}/bill`, J(mgr, "DELETE"))).res.status, 200);
  });

  it("edit_groups toggle stays in sync with the legacy managers_can_edit_groups flag", async () => {
    const edit = () => api(`/api/groups/${G1}`, J(mgr, "PUT", { newCode: G1, times: ["8PM", "1PM"] }));
    assert.equal((await edit()).res.status, 403);
    await setPerms(adm, { manager: { edit_groups: true } });
    assert.equal((await edit()).res.status, 200);
    const legacy = await api("/api/settings/permissions", H(adm));
    assert.equal(legacy.body.managers_can_edit_groups, true);
    assert.equal((await api("/api/settings/permissions", J(adm, "POST", { managers_can_edit_groups: false }))).res.status, 200);
    const after = await api("/api/settings/permissions", H(adm));
    assert.equal(after.body.permissions.manager.edit_groups, false);
    assert.equal((await edit()).res.status, 403);
  });

  it("permissions are isolated per organization", async () => {
    await setPerms(otherAdm, { manager: { excel_download: false }, agent: { final_bill: false } });
    const mine = await api("/api/settings/permissions", H(adm));
    assert.equal(mine.body.permissions.manager.excel_download, true);
    assert.equal(mine.body.permissions.agent.final_bill, true);
    assert.equal((await api(`/api/download/${s1}`, H(mgr))).res.status, 200);
  });

  it("an agent granted everything still cannot reach an unassigned group on any route", async () => {
    const all = Object.fromEntries(PERMISSION_KEYS.filter((k) => k !== "edit_groups").map((k) => [k, true]));
    await setPerms(adm, { agent: all });
    const fname = `${s2}_${G2}_${date}_8PM_BILL.xlsm`;
    const adminUp = await upload(`/api/sessions/${s2}/model-excel`, adm, makeBill([[1, "A 9 1set", 0.9, "A", "9", 12, 1]]), fname);
    assert.equal(adminUp.res.status, 200, JSON.stringify(adminUp.body));
    const adminBill = await upload(`/api/sessions/${s2}/bill`, adm, PNG_1PX, "bill.png", "bill", "image/png");
    assert.equal(adminBill.res.status, 200, JSON.stringify(adminBill.body));

    const forbidden = [
      ["GET", `/api/download/${s2}`],
      ["GET", `/api/report/group/${G2}`],
      ["GET", `/api/sessions/${s2}/validation`],
      ["PUT", `/api/sessions/${s2}/validation/1`, { rows: [{ board: "A", no: "9", price: 12, set: 1 }] }],
      ["GET", `/api/sessions/${s2}/final-bill?preview=1`],
      ["GET", `/api/sessions/${s2}/validated-excel`],
      ["GET", `/api/sessions/${s2}/bill/view`],
      ["GET", `/api/sessions/${s2}/bill/file`],
      ["DELETE", `/api/sessions/${s2}/bill`],
    ];
    for (const [method, url, body] of forbidden) {
      const r = await api(url, method === "GET" ? H(agt) : J(agt, method, body));
      assert.equal(r.res.status, 403, `${method} ${url} must stay forbidden for an unassigned agent`);
    }
    assert.equal((await upload(`/api/sessions/${s2}/bill`, agt, PNG_1PX, "bill.png", "bill", "image/png")).res.status, 403);

    const rep = await api(`/api/report/date/${date}`, H(agt));
    assert.equal(rep.res.status, 200);
    const rows = XLSX.utils.sheet_to_json(XLSX.read(rep.buffer).Sheets["Master Report"]);
    const codes = new Set(rows.map((r) => r["Group Code"]));
    assert.ok(codes.has(G1), "assigned group included");
    assert.ok(!codes.has(G2), "unassigned group must not leak into the date report");
    await setPerms(adm, defaultRolePermissions());
  });

  it("validated Excel and final-bill preview need validate while SIs are still pending", async () => {
    await setPerms(adm, { agent: { validated_excel: true, final_bill: true } });
    const pending = await db.getSessionById(s2);
    assert.ok(Number(pending.approved_si) < Number(pending.total_si), "fixture must be mid-validation");
    const assign = await api(`/api/groups/${G2}`, J(adm, "PUT", { newCode: G2, times: ["8PM"], agentIds: [Number((await api("/api/me", H(agt))).body.agentId)] }));
    assert.equal(assign.res.status, 200, JSON.stringify(assign.body));

    const xl = await api(`/api/sessions/${s2}/validated-excel`, H(agt));
    assert.equal(xl.res.status, 409, "no validate permission -> cannot pull a half-validated workbook");
    const prev = await api(`/api/sessions/${s2}/final-bill?preview=1`, H(agt));
    assert.equal(prev.res.status, 409, "preview requires validate permission");
    await setPerms(adm, { agent: { validate: true } });
    assert.equal((await api(`/api/sessions/${s2}/validated-excel`, H(agt))).res.status, 200);
    assert.equal((await api(`/api/sessions/${s2}/final-bill?preview=1`, H(agt))).res.status, 200);
    assert.equal((await api(`/api/sessions/${s2}/validated-excel`, H(mgr))).res.status, 403, "manager not assigned to G2");

    const fb = await api(`/api/sessions/${s2}/final-bill?preview=1`, H(agt));
    assert.equal(fb.body.hasFallbackImage, true);
    await setPerms(adm, { agent: { bill_view: false } });
    const fbNoView = await api(`/api/sessions/${s2}/final-bill?preview=1`, H(agt));
    assert.equal(fbNoView.body.hasFallbackImage, false, "manual image link hidden when bill_view is off");
    await setPerms(adm, defaultRolePermissions());
  });

  it("partial updates keep other toggles; full defaults restorable", async () => {
    await setPerms(adm, { agent: { excel_download: true } });
    await setPerms(adm, { manager: { validate: false } });
    const p = (await api("/api/settings/permissions", H(adm))).body.permissions;
    assert.equal(p.agent.excel_download, true);
    assert.equal(p.manager.validate, false);
    await setPerms(adm, defaultRolePermissions());
    assert.deepEqual((await api("/api/settings/permissions", H(adm))).body.permissions, defaultRolePermissions());
  });
});
