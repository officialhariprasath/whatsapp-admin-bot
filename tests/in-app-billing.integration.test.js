const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const XLSX = require("xlsx");
const JSZip = require("jszip");
const db = require("../db");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const TEMPLATE_PATH = path.join(__dirname, "..", "template_excel", "lottery_output.xlsm");
const SAMPLE_BILL_PATH = "c:\\Users\\Hari\\Downloads\\28_BILL_CHECKV2_2026-12-20_8PM_BILL.xlsm";

async function api(urlPath, options = {}) {
  const res = await fetch(BASE + urlPath, options);
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    return { res, body: await res.json() };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { res, body: buf.toString("utf8"), buffer: buf };
}

function makeBillBuffer({ rawRows = [], merges = [], validationLog = [], editedLog = [] } = {}) {
  const wb = XLSX.readFile(TEMPLATE_PATH, { bookVBA: true });
  const aoa = [["SI.NO", "Input", "Confidence", "board", "no", "price", "set"], ...rawRows];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  for (let r = 0; r < rawRows.length; r++) {
    for (const c of [4, 5, 6]) {
      if (typeof rawRows[r][c] === "string") {
        ws[XLSX.utils.encode_cell({ r: r + 1, c })] = { t: "s", v: rawRows[r][c] };
      }
    }
  }
  if (merges.length) ws["!merges"] = merges;
  wb.Sheets.Raw_Output = ws;
  if (validationLog.length) {
    wb.Sheets.Validation_Log = XLSX.utils.aoa_to_sheet([["SI.No", "Input", "Output_JSON"], ...validationLog]);
  }
  if (editedLog.length) {
    wb.Sheets.Edited_Output = XLSX.utils.aoa_to_sheet([["SI.No", "Input", "Edited_JSON "], ...editedLog]);
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
}

async function uploadMultipart(urlPath, token, buffer, filename) {
  const fd = new FormData();
  fd.append("file", new Blob([buffer]), filename);
  return api(urlPath, {
    method: "POST",
    headers: { "x-auth-token": token },
    body: fd,
  });
}

describe("in-app billing end-to-end API, ACL, multi-org isolation & edge cases", () => {
  const stamp = Date.now();
  const testDate = "2026-12-20";
  const grpA = `KLB_A_${String(stamp).slice(-4)}`;
  const grpB = `KLB_B_${String(stamp).slice(-4)}`;
  const grpUnassigned = `KLB_U_${String(stamp).slice(-4)}`;
  const grpOtherOrg = `KLB_O_${String(stamp).slice(-4)}`;

  let adminToken;
  let mgrToken;
  let agtToken;
  let otherAdminToken;
  let mgrId;
  let agtId;
  let otherOrgId;
  let sessionAId;
  let sessionBId;
  let sessionUnassignedId;
  let sessionOtherOrgId;

  before(async () => {
    await db.initTables();
    const adm = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: "admin", password: "admin123" }),
    });
    assert.equal(adm.res.status, 200);
    adminToken = adm.body.token;

    // Create Manager & Agent in Org 1
    const mRes = await api("/api/managers", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        username: `mgr_bill_${stamp}`,
        phone: `91881${String(stamp).slice(-5)}`,
        password: "mgr-pass-123",
      }),
    });
    assert.equal(mRes.res.status, 200);
    mgrId = mRes.body.manager.id;

    const aRes = await api("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        username: `agt_bill_${stamp}`,
        phone: `91771${String(stamp).slice(-5)}`,
        password: "agt-pass-123",
      }),
    });
    assert.equal(aRes.res.status, 200);
    agtId = aRes.body.agent.id;

    for (const [code, mIds, aIds] of [
      [grpA, [mgrId], [agtId]],
      [grpB, [mgrId], [agtId]],
      [grpUnassigned, [], []],
    ]) {
      const g = await api("/api/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({ code, times: ["1PM", "8PM"], managerIds: mIds, agentIds: aIds }),
      });
      assert.equal(g.res.status, 200);
    }

    const mLogin = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "manager", identifier: `mgr_bill_${stamp}`, password: "mgr-pass-123" }),
    });
    mgrToken = mLogin.body.token;

    const aLogin = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "agent", identifier: `agt_bill_${stamp}`, password: "agt-pass-123" }),
    });
    agtToken = aLogin.body.token;

    // Create ended sessions in Org 1
    sessionAId = await db.createSession(grpA, "8PM", "919900000001", testDate);
    await db.endSession(sessionAId, null);
    sessionBId = await db.createSession(grpB, "8PM", "919900000002", testDate);
    await db.endSession(sessionBId, null);
    sessionUnassignedId = await db.createSession(grpUnassigned, "8PM", "919900000003", testDate);
    await db.endSession(sessionUnassignedId, null);

    // Create isolated Org 2 + tenant admin + group + session for cross-org isolation tests
    const org2 = await db.createOrganization({ name: `Org2_${stamp}`, slug: `org2-${stamp}` });
    otherOrgId = org2.id;
    const { hashPassword } = require("../auth");
    await db.createTenantAdmin(otherOrgId, `adm2_${stamp}`, "", hashPassword("adm2-pass-123"));
    const adm2Login = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: `adm2_${stamp}`, password: "adm2-pass-123" }),
    });
    assert.equal(adm2Login.res.status, 200);
    otherAdminToken = adm2Login.body.token;

    await db.addGroup(grpOtherOrg, ["8PM"], [], [], otherOrgId);
    sessionOtherOrgId = await db.createSession(grpOtherOrg, "8PM", "919900000099", testDate);
    await db.endSession(sessionOtherOrgId, null);
  });

  after(async () => {
    for (const code of [grpA, grpB, grpUnassigned]) {
      await api(`/api/groups/${code}`, { method: "DELETE", headers: { "x-auth-token": adminToken } });
    }
    if (agtId) await api(`/api/agents/${agtId}`, { method: "DELETE", headers: { "x-auth-token": adminToken } });
    if (mgrId) await api(`/api/managers/${mgrId}`, { method: "DELETE", headers: { "x-auth-token": adminToken } });
    await db.deleteSlotResult(1, testDate, "8PM");
    if (otherOrgId) await db.deleteOrganization(otherOrgId);
    await db.pool.end();
  });

  it("enforces strict role ACL on model upload, validation, slot results, KL summary, and rate settings", async () => {
    const validBuf = makeBillBuffer({ rawRows: [[1, "BC 04", "Na", "BC", "04", 12, 2]] });

    // Agent cannot upload model excel (403)
    const agtUp = await uploadMultipart(
      `/api/sessions/${sessionAId}/model-excel`,
      agtToken,
      validBuf,
      `${sessionAId}_${grpA}_${testDate}_8PM_BILL.xlsm`
    );
    assert.equal(agtUp.res.status, 403);

    // Unassigned manager cannot upload to grpUnassigned (403)
    const mgrUnassigned = await uploadMultipart(
      `/api/sessions/${sessionUnassignedId}/model-excel`,
      mgrToken,
      validBuf,
      `${sessionUnassignedId}_${grpUnassigned}_${testDate}_8PM_BILL.xlsm`
    );
    assert.equal(mgrUnassigned.res.status, 403);

    // Cross-org admin cannot upload to Org 1 session (403)
    const crossOrg = await uploadMultipart(
      `/api/sessions/${sessionAId}/model-excel`,
      otherAdminToken,
      validBuf,
      `${sessionAId}_${grpA}_${testDate}_8PM_BILL.xlsm`
    );
    assert.equal(crossOrg.res.status, 403);

    // Agent cannot set slot results (403)
    const agtSlot = await api("/api/slot-results", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": agtToken },
      body: JSON.stringify({ date: testDate, slot: "8PM", result: "1997" }),
    });
    assert.equal(agtSlot.res.status, 403);

    // Manager & Agent CANNOT view Admin Overall KL Report (403)
    const mgrKl = await api(`/api/reports/kl-summary?from=${testDate}&to=${testDate}`, {
      headers: { "x-auth-token": mgrToken },
    });
    assert.equal(mgrKl.res.status, 403);

    const agtKl = await api(`/api/reports/kl-summary?from=${testDate}&to=${testDate}`, {
      headers: { "x-auth-token": agtToken },
    });
    assert.equal(agtKl.res.status, 403);

    // Manager CANNOT modify rates (403)
    const mgrRate = await api("/api/settings/rates", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ rates: { "1D": 11 } }),
    });
    assert.equal(mgrRate.res.status, 403);
  });

  it("rejects corrupt Excel, missing Raw_Output, and filename mismatch without ?force=1", async () => {
    const badZip = await uploadMultipart(
      `/api/sessions/${sessionAId}/model-excel`,
      mgrToken,
      Buffer.from("not-an-excel"),
      `${sessionAId}_${grpA}_${testDate}_8PM_BILL.xlsm`
    );
    assert.equal(badZip.res.status, 400);

    const noRawWb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(noRawWb, XLSX.utils.aoa_to_sheet([["X"]]), "Sheet1");
    const noRawBuf = XLSX.write(noRawWb, { type: "buffer", bookType: "xlsx" });
    const missingSheet = await uploadMultipart(
      `/api/sessions/${sessionAId}/model-excel`,
      mgrToken,
      noRawBuf,
      `${sessionAId}_${grpA}_${testDate}_8PM_BILL.xlsx`
    );
    assert.equal(missingSheet.res.status, 400);

    // Wrong group/slot in filename -> 409 FILENAME_MISMATCH unless ?force=1
    const goodBuf = makeBillBuffer({ rawRows: [[1, "BC 04", "Na", "BC", "04", 12, 2]] });
    const mismatch = await uploadMultipart(
      `/api/sessions/${sessionAId}/model-excel`,
      mgrToken,
      goodBuf,
      `99_WRONGGROUP_2026-12-20_1PM_BILL.xlsm`
    );
    assert.equal(mismatch.res.status, 409);
    assert.equal(mismatch.body.code, "FILENAME_MISMATCH");

    // Force override succeeds
    const forced = await uploadMultipart(
      `/api/sessions/${sessionAId}/model-excel?force=1`,
      mgrToken,
      goodBuf,
      `99_WRONGGROUP_2026-12-20_1PM_BILL.xlsm`
    );
    assert.equal(forced.res.status, 200);
    assert.equal(forced.body.totalSi, 1);
  });

  it("runs full RunValidation lifecycle: Na guard, invalid board/digits guard, 0-row approval, re-upload keep_approved, slot result sharing across groups, Final Bill for Agent, Validated .xlsm, and Admin KL Summary + JSONL", async () => {
    // Upload 3-SI model workbook to Session A (by Manager)
    const bufA = makeBillBuffer({
      rawRows: [
        [1, "ஆல் 04 2set", "Na", "BC", "04", "12", "2"],
        [2, "unparsed msg", "Na", "Na", "Na", "Na", "Na"],
        [3, "A 9 1set", 0.98, "A", "9", 12, 1],
      ],
    });
    const upA = await uploadMultipart(
      `/api/sessions/${sessionAId}/model-excel`,
      mgrToken,
      bufA,
      `${sessionAId}_${grpA}_${testDate}_8PM_BILL.xlsm`
    );
    assert.equal(upA.res.status, 200);
    assert.equal(upA.body.totalSi, 3);
    assert.equal(upA.body.approvedSi, 0);

    // Agent cannot view Final Bill while validation is incomplete (409)
    const earlyAgtBill = await api(`/api/sessions/${sessionAId}/final-bill`, {
      headers: { "x-auth-token": agtToken },
    });
    assert.equal(earlyAgtBill.res.status, 409);
    assert.equal(earlyAgtBill.body.code, "VALIDATION_INCOMPLETE");

    // Agent cannot access validation endpoint (403)
    const agtVal = await api(`/api/sessions/${sessionAId}/validation`, {
      headers: { "x-auth-token": agtToken },
    });
    assert.equal(agtVal.res.status, 403);

    // Manager fetches validation workspace
    const valState = await api(`/api/sessions/${sessionAId}/validation`, {
      headers: { "x-auth-token": mgrToken },
    });
    assert.equal(valState.res.status, 200);
    assert.equal(valState.body.items.length, 3);
    assert.equal(valState.body.resumeSiNo, 1);

    // Reject invalid board or wrong digit length
    const badBoard = await api(`/api/sessions/${sessionAId}/validation/1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ rows: [{ board: "XYZ", no: "04", price: 12, set: 2 }] }),
    });
    assert.equal(badBoard.res.status, 400);

    const badLen = await api(`/api/sessions/${sessionAId}/validation/1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ rows: [{ board: "ABC", no: "04", price: 12, set: 2 }] }),
    });
    assert.equal(badLen.res.status, 400);

    // Approve SI 1 with edit (change set from 2 -> 5)
    const app1 = await api(`/api/sessions/${sessionAId}/validation/1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ rows: [{ board: "BC", no: "04", price: 12, set: 5 }] }),
    });
    assert.equal(app1.res.status, 200);
    assert.equal(app1.body.item.was_edited, true);
    assert.equal(app1.body.session.approved_si, 1);
    assert.ok(
      !/[\\/](exports|uploads)[\\/]/.test(JSON.stringify(app1.body)),
      "Approval response must not expose server file paths"
    );
    assert.equal(app1.body.session.has_model_excel, true);

    // SI 2 has 'Na' -> approving raw 'Na' without confirmNa fails with 400 NA_CONFIRM_REQUIRED
    const naUnconfirmed = await api(`/api/sessions/${sessionAId}/validation/2`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ rows: [{ board: "Na", no: "Na", price: 0, set: 0 }] }),
    });
    assert.equal(naUnconfirmed.res.status, 400);
    assert.equal(naUnconfirmed.body.code, "NA_CONFIRM_REQUIRED");

    // Approve SI 2 as 0-row non-bet message (deleted row)
    const app2 = await api(`/api/sessions/${sessionAId}/validation/2`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ rows: [] }),
    });
    assert.equal(app2.res.status, 200);
    assert.equal(app2.body.item.was_edited, true);

    // Re-upload WITHOUT explicit mode when approved_si > 0 must return 409 OVERWRITE_MODE_REQUIRED
    const noModeReup = await uploadMultipart(
      `/api/sessions/${sessionAId}/model-excel`,
      mgrToken,
      bufA,
      `${sessionAId}_${grpA}_${testDate}_8PM_BILL.xlsm`
    );
    assert.equal(noModeReup.res.status, 409);
    assert.equal(noModeReup.body.code, "OVERWRITE_MODE_REQUIRED");

    // Re-upload with mode=keep_approved preserves SI 1 & SI 2 while keeping SI 3 unapproved!
    const reup = await uploadMultipart(
      `/api/sessions/${sessionAId}/model-excel?mode=keep_approved`,
      mgrToken,
      bufA,
      `${sessionAId}_${grpA}_${testDate}_8PM_BILL.xlsm`
    );
    assert.equal(reup.res.status, 200);
    assert.equal(reup.body.approvedSi, 2);

    // Approve SI 3 unedited -> all 3 SIs approved!
    const app3 = await api(`/api/sessions/${sessionAId}/validation/3`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ rows: [{ board: "A", no: "9", price: 12, set: 1 }] }),
    });
    assert.equal(app3.res.status, 200);
    assert.equal(app3.body.item.was_edited, false);
    assert.equal(app3.body.session.approved_si, 3);
    assert.equal(Boolean(app3.body.session.validated_at), true);

    // Also upload & auto-resume Session B via existing Validation_Log inside workbook!
    const bufB = makeBillBuffer({
      rawRows: [[1, "A 0 3set", 0.99, "A", "0", 12, 3]],
      validationLog: [[1, "A 0 3set", '[{"board":"A","no":"0","price":12,"set":3}]']],
    });
    const upB = await uploadMultipart(
      `/api/sessions/${sessionBId}/model-excel`,
      adminToken,
      bufB,
      `${sessionBId}_${grpB}_${testDate}_8PM_BILL.xlsm`
    );
    assert.equal(upB.res.status, 200);
    assert.equal(upB.body.approvedSi, 1, "Existing Validation_Log in .xlsm auto-resumes approved SIs");

    // Before slot result is entered: Final Bill works with hasResult=false (Awaiting Draw Result)
    const preResBill = await api(`/api/sessions/${sessionAId}/final-bill`, {
      headers: { "x-auth-token": agtToken },
    });
    assert.equal(preResBill.res.status, 200);
    assert.equal(preResBill.body.hasResult, false);

    // Manager enters 8PM Slot Result ONCE ("0904" -> D=0, A=9, B=0, C=4 -> BC="04", A="9")
    const setRes = await api("/api/slot-results", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ date: testDate, slot: "8PM", result: "0904" }),
    });
    assert.equal(setRes.res.status, 200);
    assert.equal(setRes.body.slotResult.result_4d, "0904");

    // Org 2 does NOT see Org 1's slot result!
    const org2Res = await api(`/api/slot-results?date=${testDate}`, {
      headers: { "x-auth-token": otherAdminToken },
    });
    assert.equal(org2Res.res.status, 200);
    assert.equal(org2Res.body.results.length, 0);

    // BOTH Session A and Session B in Org 1 immediately reflect result "0904"!
    // Agent views Session A Final Bill:
    // Session A has BC "04" set 5 (wins 5000) + A "9" set 1 (wins 100) => Qty=6, T.Rate=62.4, Prize=5100, Balance=-5037.6
    const agtBillA = await api(`/api/sessions/${sessionAId}/final-bill`, {
      headers: { "x-auth-token": agtToken },
    });
    assert.equal(agtBillA.res.status, 200);
    assert.equal(agtBillA.body.hasResult, true);
    assert.equal(agtBillA.body.result4d, "0904");
    assert.deepEqual(agtBillA.body.report.subTotal, {
      qty: 6,
      tRate: 62.4,
      prize: 5100,
      balance: -5037.6,
    });

    // Session B Final Bill (A "0" set 3 vs A="9" -> Qty=3, T.Rate=31.2, Prize=0, Balance=31.2)
    const mgrBillB = await api(`/api/sessions/${sessionBId}/final-bill`, {
      headers: { "x-auth-token": mgrToken },
    });
    assert.equal(mgrBillB.res.status, 200);
    assert.deepEqual(mgrBillB.body.report.subTotal, {
      qty: 3,
      tRate: 31.2,
      prize: 0,
      balance: 31.2,
    });

    // Download Validated .xlsm (Manager allowed, Agent 403)
    const agtDl = await api(`/api/sessions/${sessionAId}/validated-excel`, {
      headers: { "x-auth-token": agtToken },
    });
    assert.equal(agtDl.res.status, 403);

    const mgrDl = await api(`/api/sessions/${sessionAId}/validated-excel`, {
      headers: { "x-auth-token": mgrToken },
    });
    assert.equal(mgrDl.res.status, 200);
    const z = await JSZip.loadAsync(mgrDl.buffer);
    assert.ok(z.file("xl/vbaProject.bin"));
    const dlWb = XLSX.read(mgrDl.buffer, { type: "buffer" });
    assert.equal(dlWb.Sheets.Final_Output.C2.v, "04");
    assert.equal(String(dlWb.Sheets.Final_Output.K4.v), "0904");
    assert.equal(dlWb.Sheets.Final_Output.N22.v, 5100);

    // Admin Overall KL Summary (JSON + XLSX + Edited JSONL)
    const klJson = await api(`/api/reports/kl-summary?from=${testDate}&to=${testDate}`, {
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(klJson.res.status, 200);
    // Filter our two test groups to verify exact cross-group math regardless of any pre-existing sessions on testDate
    const ourRows = klJson.body.bySession.filter((s) => [sessionAId, sessionBId].includes(s.sessionId));
    assert.equal(ourRows.length, 2);
    const combinedPrize = ourRows.reduce((acc, s) => acc + s.prize, 0);
    assert.equal(combinedPrize, 5100);

    const klXlsx = await api(`/api/reports/kl-summary?from=${testDate}&to=${testDate}&format=xlsx`, {
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(klXlsx.res.status, 200);
    const sumWb = XLSX.read(klXlsx.buffer, { type: "buffer" });
    assert.deepEqual(sumWb.SheetNames, ["Summary_By_Group", "Summary_By_Ticket", "Slot_Breakdown"]);

    const jsonlRes = await api(
      `/api/reports/kl-summary?from=${testDate}&to=${testDate}&group=${grpA}&format=edited-jsonl`,
      { headers: { "x-auth-token": adminToken } }
    );
    assert.equal(jsonlRes.res.status, 200);
    const lines = jsonlRes.body.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2, "SI 1 and SI 2 were edited; SI 3 was approved unedited");
    assert.deepEqual(lines.map((l) => l.si_no), [1, 2]);
  });

  it("processes the real 71-SI / 320-row Kaggle sample 28_BILL_CHECKV2 end-to-end through HTTP when present", async (t) => {
    if (!fs.existsSync(SAMPLE_BILL_PATH)) {
      t.skip("Sample file not present");
      return;
    }
    const sampleDate = "2026-12-21";
    const sId = await db.createSession(grpA, "8PM", "919900000077", sampleDate);
    await db.endSession(sId, null);

    try {
      const sampleBuf = fs.readFileSync(SAMPLE_BILL_PATH);
      const up = await uploadMultipart(
        `/api/sessions/${sId}/model-excel?force=1`,
        adminToken,
        sampleBuf,
        path.basename(SAMPLE_BILL_PATH)
      );
      assert.equal(up.res.status, 200);
      assert.equal(up.body.totalSi, 71);

      const val = await api(`/api/sessions/${sId}/validation`, {
        headers: { "x-auth-token": adminToken },
      });
      assert.equal(val.body.items.length, 71);

      // Approve all 71 SIs 1-by-1 exactly like operator RunValidation
      for (const item of val.body.items) {
        const r = await api(`/api/sessions/${sId}/validation/${item.si_no}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
          body: JSON.stringify({ rows: item.raw_rows }),
        });
        assert.equal(r.res.status, 200);
      }

      await api("/api/slot-results", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({ date: sampleDate, slot: "8PM", result: "1997" }),
      });

      const bill = await api(`/api/sessions/${sId}/final-bill`, {
        headers: { "x-auth-token": agtToken },
      });
      assert.equal(bill.res.status, 200);
      assert.deepEqual(bill.body.report.subTotal, {
        qty: 1424,
        tRate: 18820.3,
        prize: 512800,
        balance: -493979.7,
      });
    } finally {
      await db.deleteSlotResult(1, sampleDate, "8PM");
      await db.pool.query("DELETE FROM sessions WHERE id = $1", [sId]);
    }
  });

  it("supports per-group Admin rate/prize validation, active-session guard, input_text mismatch guard, and zero orphan validated files", async () => {
    const emptyDate = "2026-12-22";
    const sActive = await db.createSession(grpA, "1PM", "919900000088", emptyDate);

    try {
      // Cannot upload Model Excel while session is still active ('started') -> 409
      const emptyBuf = makeBillBuffer({ rawRows: [] });
      const activeUp = await uploadMultipart(
        `/api/sessions/${sActive}/model-excel?force=1`,
        adminToken,
        emptyBuf,
        `${sActive}_${grpA}_${emptyDate}_1PM_BILL.xlsm`
      );
      assert.equal(activeUp.res.status, 409);

      await db.endSession(sActive, null);

      // Zero-SI model workbook (ended session with 0 messages) succeeds
      const up = await uploadMultipart(
        `/api/sessions/${sActive}/model-excel?force=1`,
        adminToken,
        emptyBuf,
        `${sActive}_${grpA}_${emptyDate}_1PM_BILL.xlsm`
      );
      assert.equal(up.res.status, 200);
      assert.equal(up.body.totalSi, 0);
      assert.equal(up.body.isValidated, true);

      // Malformed prize payload rejected with 400
      const badPrize = await api("/api/settings/rates", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({ prizes: { "3D_10": { fullWin: "not-a-number" } } }),
      });
      assert.equal(badPrize.res.status, 400);

      // Cross-org group rate delete rejected with 404
      const crossDel = await api(`/api/settings/rates/${grpOtherOrg}`, {
        method: "DELETE",
        headers: { "x-auth-token": adminToken },
      });
      assert.equal(crossDel.res.status, 404);

      // Override rate on grpA ("1D": 11.0, then partial update "2D": 11.5 preserves "1D": 11.0!)
      await api("/api/settings/rates", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({ groupCode: grpA, rates: { "1D": 11 } }),
      });
      await api("/api/settings/rates", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({ groupCode: grpA, rates: { "2D": 11.5 } }),
      });

      // The already generated bill keeps its rates until an SI is re-approved
      const billFrozen = await api(`/api/sessions/${sessionAId}/final-bill`, {
        headers: { "x-auth-token": adminToken },
      });
      assert.equal(billFrozen.body.report.rows.find((r) => r.ticket === "1D").rate, 10.4);
      assert.equal(billFrozen.body.ratesOutdated, true);
      const reapprove = await api(`/api/sessions/${sessionAId}/validation/3`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
        body: JSON.stringify({ rows: [{ board: "A", no: "9", price: 12, set: 1 }] }),
      });
      assert.equal(reapprove.res.status, 200);

      const billOvr = await api(`/api/sessions/${sessionAId}/final-bill`, {
        headers: { "x-auth-token": adminToken },
      });
      assert.equal(billOvr.res.status, 200);
      assert.equal(billOvr.body.report.rows.find((r) => r.ticket === "1D").rate, 11);
      assert.equal(billOvr.body.report.rows.find((r) => r.ticket === "2D").rate, 11.5);

      // Remove override -> falls back to org default 10.4
      const delRate = await api(`/api/settings/rates/${grpA}`, {
        method: "DELETE",
        headers: { "x-auth-token": adminToken },
      });
      assert.equal(delRate.res.status, 200);

      // Verify keep_approved does NOT preserve approval when input_text changed on SI #1
      const changedTextBuf = makeBillBuffer({
        rawRows: [[1, "DIFFERENT MESSAGE 999", "Na", "ABC", "999", 12, 1]],
      });
      const diffReup = await uploadMultipart(
        `/api/sessions/${sActive}/model-excel?force=1&mode=reset`,
        adminToken,
        makeBillBuffer({ rawRows: [[1, "ORIG MSG", "Na", "A", "5", 12, 1]] }),
        `${sActive}_${grpA}_${emptyDate}_1PM_BILL.xlsm`
      );
      assert.equal(diffReup.res.status, 200);
      await api(`/api/sessions/${sActive}/validation/1`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({ rows: [{ board: "A", no: "5", price: 12, set: 1 }] }),
      });
      const reupChanged = await uploadMultipart(
        `/api/sessions/${sActive}/model-excel?force=1&mode=keep_approved`,
        adminToken,
        changedTextBuf,
        `${sActive}_${grpA}_${emptyDate}_1PM_BILL.xlsm`
      );
      assert.equal(reupChanged.res.status, 200);
      assert.equal(reupChanged.body.approvedSi, 0, "Changed input_text must require fresh human approval");

      // Verify orphan validated_<id>.xlsm cleanup on group delete even when validated_excel_path=NULL
      const tmpGrp = `KLB_DEL_${Date.now()}`;
      await api("/api/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({ code: tmpGrp, times: ["8PM"] }),
      });
      const sTmp = await db.createSession(tmpGrp, "8PM", "919900000066", emptyDate);
      await db.endSession(sTmp, null);
      await uploadMultipart(
        `/api/sessions/${sTmp}/model-excel?force=1`,
        adminToken,
        emptyBuf,
        `${sTmp}_${tmpGrp}_${emptyDate}_8PM_BILL.xlsm`
      );
      await api(`/api/sessions/${sTmp}/validated-excel`, { headers: { "x-auth-token": adminToken } });
      const cachedFile = path.join(__dirname, "..", "uploads", "validated_excels", `validated_${sTmp}.xlsm`);
      assert.equal(fs.existsSync(cachedFile), true);
      // Mutate slot result -> sets validated_excel_path = NULL in DB while file is on disk
      await db.upsertSlotResult(1, emptyDate, "8PM", "1234", "admin");
      await api(`/api/groups/${tmpGrp}`, { method: "DELETE", headers: { "x-auth-token": adminToken } });
      assert.equal(fs.existsSync(cachedFile), false, "Orphan validated .xlsm removed on group delete");
      await db.deleteSlotResult(1, emptyDate, "8PM");
    } finally {
      await db.pool.query("DELETE FROM sessions WHERE id = $1", [sActive]);
    }
  });
});
