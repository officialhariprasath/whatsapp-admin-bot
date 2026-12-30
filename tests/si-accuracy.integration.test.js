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
  if (ct.includes("application/json")) return { res, body: await res.json() };
  return { res, buffer: Buffer.from(await res.arrayBuffer()) };
}
const J = (token, method, body) => ({
  method,
  headers: { "Content-Type": "application/json", "x-auth-token": token },
  body: body === undefined ? undefined : JSON.stringify(body),
});

function makeBill(rawRows) {
  const wb = XLSX.readFile(TEMPLATE_PATH, { bookVBA: true });
  wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet([
    ["SI.NO", "Input", "Confidence", "board", "no", "price", "set"],
    ...rawRows,
  ]);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
}

describe("SI accuracy: an SI counts as edited only when its approved rows differ from the bot's rows", () => {
  const stamp = Date.now();
  const sfx = String(stamp).slice(-5);
  const date = "2026-12-18";
  const G = `ACC_${sfx}`;
  let orgId;
  let adm;
  let sid;
  let excelPath;

  const ORIGINAL = {
    1: [{ board: "A", no: "9", price: 12, set: 1 }],
    2: [{ board: "BC", no: "04", price: 12, set: 2 }],
    3: [{ board: "ABC", no: "123", price: 12, set: 3 }],
    4: [{ board: "AB", no: "45", price: 12, set: 4 }],
  };
  const approve = (siNo, rows, extra = {}) =>
    api(`/api/sessions/${sid}/validation/${siNo}`, J(adm, "PUT", { rows, ...extra }));

  before(async () => {
    await db.initTables();
    const org = await db.createOrganization({ name: `Acc_${stamp}`, slug: `acc-${stamp}` });
    orgId = org.id;
    await db.createTenantAdmin(orgId, `aadm_${stamp}`, "", hashPassword("aadm-pass-1"));
    adm = (await api("/api/login", J("", "POST", { identifier: `aadm_${stamp}`, password: "aadm-pass-1" }))).body.token;
    const g = await api("/api/groups", J(adm, "POST", { code: G, times: ["8PM"] }));
    assert.equal(g.res.status, 200, JSON.stringify(g.body));

    sid = await db.createSession(G, "8PM", `91667${sfx}`, date);
    const exportsDir = path.join(__dirname, "..", "exports");
    fs.mkdirSync(exportsDir, { recursive: true });
    excelPath = path.join(exportsDir, `acc_test_${stamp}.xlsx`);
    fs.writeFileSync(excelPath, makeBill([]));
    await db.markSessionEnding(sid);
    await db.completeExport(sid, excelPath);

    const bill = makeBill([
      [1, "A 9 1set", 0.9, "A", "9", 12, 1],
      [2, "BC 04 2set", 0.9, "BC", "04", 12, 2],
      [3, "ABC 123 3set", 0.9, "ABC", "123", 12, 3],
      [4, "AB 45 4set", 0.9, "AB", "45", 12, 4],
    ]);
    const fd = new FormData();
    fd.append("file", new Blob([bill]), `${sid}_${G}_${date}_8PM_BILL.xlsm`);
    const up = await api(`/api/sessions/${sid}/model-excel`, { method: "POST", headers: { "x-auth-token": adm }, body: fd });
    assert.equal(up.res.status, 200, JSON.stringify(up.body));
  });

  after(async () => {
    try {
      fs.unlinkSync(excelPath);
    } catch {}
    const row = sid ? await db.getSessionById(sid) : null;
    for (const p of [row?.model_excel_path, row?.validated_excel_path]) {
      try {
        if (p) fs.unlinkSync(p);
      } catch {}
    }
    if (orgId) await db.deleteOrganization(orgId);
    await db.pool.end();
  });

  it("opening the editor (wasEdited: true) but approving the original rows is NOT an edit", async () => {
    const r = await approve(1, ORIGINAL[1], { wasEdited: true });
    assert.equal(r.res.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.item.was_edited, false);
    assert.equal(r.body.session.approved_si, 1);
    assert.equal(r.body.session.edited_si, 0);
  });

  it("changing a row counts as an edit", async () => {
    const r = await approve(2, [{ ...ORIGINAL[2][0], set: 5 }]);
    assert.equal(r.body.item.was_edited, true);
    assert.equal(r.body.session.edited_si, 1);
  });

  it("re-approving an edited SI with the bot's original rows clears the edit", async () => {
    const r = await approve(2, ORIGINAL[2]);
    assert.equal(r.body.item.was_edited, false);
    assert.equal(r.body.session.edited_si, 0);
  });

  it("KL summary reports correct / edited / accuracy % from the approved SIs", async () => {
    await approve(3, [{ ...ORIGINAL[3][0], price: 20 }]);
    await approve(4, ORIGINAL[4]);
    const rep = await api(`/api/reports/kl-summary?from=${date}&to=${date}&group=${G}`, { headers: { "x-auth-token": adm } });
    assert.equal(rep.res.status, 200, JSON.stringify(rep.body));
    const s = rep.body.bySession.find((x) => x.sessionId === sid);
    assert.equal(s.approvedSi, 4);
    assert.equal(s.editedSi, 1);
    assert.equal(s.correctSi, 3);
    assert.equal(s.accuracyPct, 75);
    assert.equal(rep.body.overall.accuracyPct, 75);
  });
});
