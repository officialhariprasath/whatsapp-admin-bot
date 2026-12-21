const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const XLSX = require("xlsx");
const JSZip = require("jszip");
const db = require("../db");
const {
  vbaVal,
  stripXmlControlChars,
  parseModelWorkbook,
  calculateKlReport,
  buildValidatedWorkbook,
} = require("../kl-engine");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const ROOT = path.join(__dirname, "..");
const TEMPLATE_PATH = path.join(ROOT, "template_excel", "lottery_output.xlsm");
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

function makeBillBuffer({ rawRows = [], merges = [], validationLog = [], editedLog = [], bookType = "xlsm" } = {}) {
  const wb =
    bookType === "xlsm"
      ? XLSX.readFile(TEMPLATE_PATH, { bookVBA: true })
      : XLSX.utils.book_new();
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
  if (bookType === "xlsm") {
    wb.Sheets.Raw_Output = ws;
    if (validationLog.length) {
      wb.Sheets.Validation_Log = XLSX.utils.aoa_to_sheet([["SI.No", "Input", "Output_JSON"], ...validationLog]);
    }
    if (editedLog.length) {
      wb.Sheets.Edited_Output = XLSX.utils.aoa_to_sheet([["SI.No", "Input", "Edited_JSON "], ...editedLog]);
    }
    return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
  }
  XLSX.utils.book_append_sheet(wb, ws, "Raw_Output");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["SI.No", "board", "no", "price", "set"]]), "Final_Output");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["SI.No", "Input", "Output_JSON"]]), "Validation_Log");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["SI.No", "Input", "Edited_JSON "]]), "Edited_Output");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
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

describe("extreme edge cases: OOXML openpyxl paths, styles, XML chars & .xlsx/.xlsm parity", () => {
  it("populates Final_Output, Validation_Log, and Edited_Output on openpyxl (/xl/worksheets/...) workbooks", async () => {
    // Simulate openpyxl's root-anchored Target="/xl/worksheets/sheet2.xml" (and verify real Kaggle sample if present)
    const baseBuf = fs.existsSync(SAMPLE_BILL_PATH)
      ? fs.readFileSync(SAMPLE_BILL_PATH)
      : makeBillBuffer({ rawRows: [[1, "Dear 8\nRs60\n722", 0.99, "ABC", "722", 60, 1]] });

    const zipIn = await JSZip.loadAsync(baseBuf);
    const relsPath = "xl/_rels/workbook.xml.rels";
    const relsXml = await zipIn.file(relsPath).async("string");
    // Ensure root-prefixed /xl/ targets like Python openpyxl produces
    const openpyxlRels = relsXml.replace(/Target="(?!\/xl\/)(worksheets\/[^"]+)"/g, 'Target="/xl/$1"');
    zipIn.file(relsPath, openpyxlRels);
    const openpyxlBuf = await zipIn.generateAsync({ type: "nodebuffer" });

    const parsed = parseModelWorkbook(openpyxlBuf);
    const siItems = parsed.siBlocks.map((b, idx) => ({
      si_no: b.si_no,
      input_text: b.input_text,
      raw_rows: b.raw_rows,
      approved_rows: b.raw_rows,
      is_approved: true,
      was_edited: idx === 0,
    }));

    const outBuf = await buildValidatedWorkbook(openpyxlBuf, {
      groupCode: "BILL_CHECKV2",
      resultRaw: "0997",
      siItems,
    });

    const outWb = XLSX.read(outBuf, { type: "buffer" });
    const fin = outWb.Sheets.Final_Output;
    const vlog = outWb.Sheets.Validation_Log;
    const elog = outWb.Sheets.Edited_Output;

    assert.ok(fin.A2, "Final_Output!A2 must be populated on openpyxl workbooks");
    assert.equal(fin.K3?.v, "BILL_CHECKV2");
    assert.equal(fin.K4?.v, "0997", "Leading zero in K4 result must survive");
    assert.ok(Number(fin.L22?.v) > 0, "Sub Total Qty in L22 must be populated");
    assert.equal(vlog.A2?.v, 1, "Validation_Log!A2 must be populated");
    assert.equal(elog.A2?.v, 1, "Edited_Output!A2 must be populated");
  });

  it("never writes out-of-bounds style s='5' when xl/styles.xml has fewer than 6 cellXfs entries", async () => {
    const sheetJsXlsm = makeBillBuffer({
      rawRows: [[1, "A 05", 0.95, "AB", "05", 12, 2]],
    });
    const outBuf = await buildValidatedWorkbook(sheetJsXlsm, {
      groupCode: "STYLE_SAFE",
      resultRaw: "1205",
      siItems: [
        {
          si_no: 1,
          input_text: "A 05",
          raw_rows: [{ board: "AB", no: "05", price: 12, set: 2 }],
          approved_rows: [{ board: "AB", no: "05", price: 12, set: 2 }],
          is_approved: true,
          was_edited: false,
        },
      ],
    });
    const zip = await JSZip.loadAsync(outBuf);
    const stylesXml = await zip.file("xl/styles.xml").async("string");
    const xfCountMatch = stylesXml.match(/<cellXfs[^>]*count="(\d+)"/);
    const xfCount = xfCountMatch ? Number(xfCountMatch[1]) : 0;
    if (xfCount <= 5) {
      for (const name of Object.keys(zip.files)) {
        if (name.startsWith("xl/worksheets/") && name.endsWith(".xml")) {
          const xml = await zip.file(name).async("string");
          assert.doesNotMatch(xml, /s="5"/, `${name} must not reference nonexistent style s="5"`);
        }
      }
    }
  });

  it("strips XML 1.0 illegal characters (\\x0B, \\uFFFE, \\uFFFF, lone surrogates) while keeping astral emojis & entities", async () => {
    const nasty = "Tamil தமிழ் 🎯🔥 & < > \" ' \x00\x0B\x1F\uFFFE\uFFFF" + "\uD800" + "end";
    const cleaned = stripXmlControlChars(nasty);
    assert.ok(!cleaned.includes("\x0B"), "Vertical tab stripped");
    assert.ok(!cleaned.includes("\uFFFE"), "U+FFFE stripped");
    assert.ok(!cleaned.includes("\uFFFF"), "U+FFFF stripped");
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cleaned), "Unpaired high surrogate stripped");
    assert.ok(cleaned.includes("🎯🔥"), "Valid astral surrogate pair preserved");
    assert.ok(cleaned.includes("தமிழ்"), "Tamil Unicode preserved");

    const buf = makeBillBuffer({ rawRows: [[1, "test", 0.9, "A", "4", 12, 1]] });
    const outBuf = await buildValidatedWorkbook(buf, {
      groupCode: "XML_EDGE",
      resultRaw: "1234",
      siItems: [
        {
          si_no: 1,
          input_text: nasty,
          raw_rows: [{ board: "A", no: "4", price: 12, set: 1 }],
          approved_rows: [{ board: "A", no: "4", price: 12, set: 1 }],
          is_approved: true,
          was_edited: true,
        },
      ],
    });
    const outWb = XLSX.read(outBuf, { type: "buffer" });
    const savedInput = outWb.Sheets.Validation_Log.B2?.v || "";
    assert.ok(savedInput.includes("🎯🔥"));
    assert.ok(!savedInput.includes("\uFFFE"));
  });
});

describe("extreme edge cases: vbaVal, Na billing, duplicate SI, and permutation boundaries", () => {
  it("vbaVal safely handles 309+ digit overflow, -0, booleans, arrays, and broken-toString objects", () => {
    assert.equal(vbaVal("9".repeat(320)), 0, "309+ digits must not return Infinity");
    assert.equal(vbaVal("-" + "9".repeat(320)), 0, "Negative 309+ digits must not return -Infinity");
    assert.equal(vbaVal(1e308 * 2), 0);
    assert.ok(Object.is(vbaVal("-0"), 0), "-0 must normalize to +0");
    assert.ok(Object.is(vbaVal(-0), 0), "numeric -0 must normalize to +0");
    assert.equal(vbaVal(true), 0);
    assert.equal(vbaVal([12, 999]), 0);
    assert.doesNotThrow(() => {
      assert.equal(vbaVal({ toString: null, valueOf: null }), 0);
    });
  });

  it("calculateKlReport ignores confirmed Na / non-digit / non-positive / overlong rows and prevents unpadded suffix wins", () => {
    const rep = calculateKlReport(
      [
        { board: "ABC", no: "Na", price: 60, set: 5 },
        { board: "Na", no: "234", price: 60, set: 5 },
        { board: "A", no: "2", price: 12, set: -10 },
        { board: "A", no: "2", price: -12, set: 5 },
        { board: "DABC", no: "99234", price: 100, set: 1 }, // 5 digits (>4) skipped completely!
        { board: "ABC", no: "9234", price: 60, set: 1 }, // 4 digits (>3) on 3D board skipped completely!
        { board: "ABC", no: "34", price: 60, set: 1 }, // 2 digits (<3, Excel stripped leading 0): bills qty=1 (tRate=50), NEVER wins bcWin!
        { board: "A", no: "2", price: 12, set: 3 }, // Valid 1D row -> qty=3, tRate=31.2, prize=300
      ],
      "1234"
    );
    assert.equal(rep.subTotal.qty, 4);
    assert.equal(rep.subTotal.tRate, 81.2);
    assert.equal(rep.subTotal.prize, 300);
    assert.equal(rep.subTotal.balance, -218.8);
  });

  it("handles 0000, 1111, 1112, 1122, 1223, 1234 on 3DBox/4DBox and triple-match 0777 on 1DALL/2DALL", () => {
    // 0000: 4DBox "0000" -> 1 unique perm, 3DBox "000" -> 1 unique perm
    const r0000 = calculateKlReport(
      [
        { board: "4DBox", no: "0000", price: 100, set: 2 }, // qty=2, rate=86 -> tRate=172, prize=500000*2=1000000
        { board: "3DBox", no: "000", price: 60, set: 1 }, // qty=1, rate=50 -> tRate=50, prize=30000
      ],
      "0000"
    );
    assert.equal(r0000.subTotal.qty, 3);
    assert.equal(r0000.subTotal.tRate, 222);
    assert.equal(r0000.subTotal.prize, 1030000);

    // 4DBox permutation counts: 1111->1, 1112->4, 1122->6, 1223->12, 1234->24
    const permCases = [
      ["1111", 1],
      ["1112", 4],
      ["1122", 6],
      ["1223", 12],
      ["1234", 24],
    ];
    for (const [num, expectedPerms] of permCases) {
      const rep = calculateKlReport([{ board: "4DBox", no: num, price: 20, set: 1 }], "9999");
      assert.equal(rep.subTotal.qty, expectedPerms, `4DBox ${num} should have ${expectedPerms} perms`);
    }

    // 0777 -> D=0, A=7, B=7, C=7 -> 1DALL "7" wins 3x (300), 2DALL "77" wins 3x (3000)
    const r0777 = calculateKlReport(
      [
        { board: "1DALL", no: "7", price: 12, set: 1 },
        { board: "2DALL", no: "77", price: 12, set: 1 },
      ],
      "0777"
    );
    assert.equal(r0777.subTotal.qty, 6);
    assert.equal(r0777.subTotal.prize, 3300);
  });

  it("parseModelWorkbook rejects duplicate SI.No, INT4 overflow SI.No, and resets block on non-positive col A", () => {
    const dupBuf = makeBillBuffer({
      rawRows: [
        [1, "msg1", 0.9, "A", "1", 12, 1],
        [1, "msg2", 0.9, "A", "2", 12, 1],
      ],
    });
    assert.throws(() => parseModelWorkbook(dupBuf), /Duplicate SI/i);

    const overflowBuf = makeBillBuffer({
      rawRows: [[3000000000, "msg1", 0.9, "A", "1", 12, 1]],
    });
    assert.throws(() => parseModelWorkbook(overflowBuf), /Invalid SI/i);

    const subtotalBuf = makeBillBuffer({
      rawRows: [
        [1, "msg1", 0.9, "A", "1", 12, 1],
        ["SUBTOTAL", "footer", "", "", "", "", ""],
        [null, "", "", "A", "9", 12, 99], // Must NOT attach to SI #1 after SUBTOTAL row!
      ],
    });
    const parsed = parseModelWorkbook(subtotalBuf);
    assert.equal(parsed.siBlocks.length, 1);
    assert.equal(parsed.siBlocks[0].raw_rows.length, 1);
  });

  it("UI static safety: Mixed rate display, zero inline string onclick XSS sinks, Enter repeat guard, and navigate-only offline SW", () => {
    const appJs = fs.readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
    const mgrJs = fs.readFileSync(path.join(ROOT, "public", "manager.js"), "utf8");
    const agtJs = fs.readFileSync(path.join(ROOT, "public", "agent.js"), "utf8");
    const valJs = fs.readFileSync(path.join(ROOT, "public", "validation-modal.js"), "utf8");
    const swJs = fs.readFileSync(path.join(ROOT, "public", "sw.js"), "utf8");

    assert.match(appJs, /typeof\s+t\.rate\s*===\s*["']string["']/);
    assert.doesNotMatch(appJs, /onclick="[^"]*\$\{(?:g\.code|gc)\}/);
    assert.doesNotMatch(mgrJs, /onclick="[^"]*\$\{(?:g\.code|code)\}/);
    assert.doesNotMatch(agtJs, /onclick="[^"]*\$\{escapeHtml\((?:r\.group_code|g\.code)\)\}/);
    assert.match(valJs, /e\.repeat/);
    assert.match(swJs, /mode\s*===\s*["']navigate["']/);
  });
});

describe("extreme HTTP, security, multi-tenant & concurrency integration edge cases", () => {
  const stamp = Date.now();
  const suffix = String(stamp).slice(-5);
  const testDate = "2099-11-15";
  const grpMain = `EXT_M_${suffix}`;
  const grpRenamed = `EXT_R_${suffix}`;
  const grpOrg2 = `EXT_O2_${suffix}`;

  let adminToken;
  let mgrToken;
  let agtToken;
  let saToken;
  let org2Id;
  let org2AdminToken;
  let mgrId;
  let agtId;
  const createdSessionIds = [];

  before(async () => {
    await db.initTables();
    const adm = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: "admin", password: process.env.ADMIN_PASSWORD || "admin123" }),
    });
    assert.equal(adm.res.status, 200);
    adminToken = adm.body.token;

    const mgrRes = await api("/api/managers", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        phone: `9187700${suffix}`,
        username: `ext_mgr_${suffix}`,
        password: "pass1234",
      }),
    });
    assert.equal(mgrRes.res.status, 200);
    mgrId = mgrRes.body.manager.id;

    const agtRes = await api("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        phone: `9186600${suffix}`,
        username: `ext_agt_${suffix}`,
        password: "pass1234",
      }),
    });
    assert.equal(agtRes.res.status, 200);
    agtId = agtRes.body.agent.id;

    const gRes = await api("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        code: grpMain,
        times: ["1PM", "8PM"],
        agentIds: [agtId],
        managerIds: [mgrId],
      }),
    });
    assert.equal(gRes.res.status, 200);

    mgrToken = (
      await api("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "manager", identifier: `ext_mgr_${suffix}`, password: "pass1234" }),
      })
    ).body.token;

    agtToken = (
      await api("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "agent", identifier: `ext_agt_${suffix}`, password: "pass1234" }),
      })
    ).body.token;

    const saLogin = await api("/api/superadmin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: process.env.SUPERADMIN_USERNAME || "superadmin",
        password: process.env.SUPERADMIN_PASSWORD || "superadmin123",
      }),
    });
    assert.equal(saLogin.res.status, 200);
    saToken = saLogin.body.token;

    const org2 = await api("/api/superadmin/orgs", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-superadmin-token": saToken },
      body: JSON.stringify({
        name: `ExtOrg2 ${suffix}`,
        slug: `ext-org2-${suffix}`,
        adminUsername: `ext_o2_${suffix}`,
        adminPassword: "pass1234",
      }),
    });
    assert.equal(org2.res.status, 200);
    org2Id = org2.body.org.id;

    org2AdminToken = (
      await api("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", identifier: `ext_o2_${suffix}`, password: "pass1234" }),
      })
    ).body.token;

    await api("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": org2AdminToken },
      body: JSON.stringify({ code: grpOrg2, times: ["8PM"] }),
    });
  });

  after(async () => {
    for (const code of [grpMain, grpRenamed]) {
      await api(`/api/groups/${encodeURIComponent(code)}`, {
        method: "DELETE",
        headers: { "x-auth-token": adminToken },
      }).catch(() => {});
    }
    if (mgrId) {
      await api(`/api/managers/${mgrId}`, { method: "DELETE", headers: { "x-auth-token": adminToken } }).catch(() => {});
    }
    if (agtId) {
      await api(`/api/agents/${agtId}`, { method: "DELETE", headers: { "x-auth-token": adminToken } }).catch(() => {});
    }
    if (org2Id && saToken) {
      await api(`/api/superadmin/orgs/${org2Id}`, {
        method: "DELETE",
        headers: { "x-superadmin-token": saToken },
      }).catch(() => {});
    }
    await db.deleteSlotResult(1, testDate, "8PM").catch(() => {});
  });

  it("blocks group_code path traversal & XSS payloads, and supports safe group rename with sessions & rate overrides", async () => {
    for (const badCode of ["../PUBLIC/PWN", "A\\..\\B", "G1');alert(1)//", 'BAD"CODE', "SPACE CODE", "A".repeat(55)]) {
      const r = await api("/api/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({ code: badCode, times: ["1PM"] }),
      });
      assert.equal(r.res.status, 400, `Expected 400 for unsafe group code: ${badCode}`);
    }

    for (const badTimes of [[`1PM" onload="alert(1)`], ["1PM');alert(1)//"], [""], [123]]) {
      const r = await api("/api/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
        body: JSON.stringify({ code: `SAFE_${suffix}`, times: badTimes }),
      });
      assert.equal(r.res.status, 400, `Expected 400 for unsafe times: ${JSON.stringify(badTimes)}`);
    }

    // Create a session + group rate override on grpMain, then rename grpMain -> grpRenamed -> grpMain!
    const sid = await db.createSession(grpMain, "1PM", `9186600${suffix}`, testDate);
    createdSessionIds.push(sid);
    await db.markSessionEnding(sid);
    await db.completeExport(sid, "");

    const putRate = await api("/api/settings/rates", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({ groupCode: grpMain, rates: { "1D": 11 } }),
    });
    assert.equal(putRate.res.status, 200);

    const ren1 = await api(`/api/groups/${grpMain}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        newCode: grpRenamed,
        times: ["1PM", "8PM"],
        agentIds: [agtId],
        managerIds: [mgrId],
      }),
    });
    assert.equal(ren1.res.status, 200, `Group rename failed: ${JSON.stringify(ren1.body)}`);

    const updatedSession = await db.getSessionById(sid);
    assert.equal(updatedSession.group_code, grpRenamed);

    // Rename back to grpMain so subsequent tests use grpMain
    const ren2 = await api(`/api/groups/${grpRenamed}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": adminToken },
      body: JSON.stringify({
        newCode: grpMain,
        times: ["1PM", "8PM"],
        agentIds: [agtId],
        managerIds: [mgrId],
      }),
    });
    assert.equal(ren2.res.status, 200);
    await api(`/api/settings/rates/${grpMain}`, {
      method: "DELETE",
      headers: { "x-auth-token": adminToken },
    });
  });

  it("prevents cross-tenant phone hijack on POST /api/settings/identity and isolates concurrent master date reports", async () => {
    // Org 2 Admin tries to claim Org 1 Agent's phone number -> must be rejected with 400!
    const hijack = await api("/api/settings/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": org2AdminToken },
      body: JSON.stringify({ username: `ext_o2_${suffix}`, phone: `9186600${suffix}` }),
    });
    assert.equal(hijack.res.status, 400, "Must block claiming another user's phone in settings/identity");

    // Concurrent master date reports for Org 1 and Org 2 on the same date must never mix orgs or write shared file
    const sOrg2 = await db.createSession(grpOrg2, "8PM", "917550099999", testDate);
    await db.markSessionEnding(sOrg2);
    await db.completeExport(sOrg2, "");

    const [rep1, rep2] = await Promise.all([
      api(`/api/report/date/${testDate}`, { headers: { "x-auth-token": adminToken } }),
      api(`/api/report/date/${testDate}`, { headers: { "x-auth-token": org2AdminToken } }),
    ]);
    assert.equal(rep1.res.status, 200);
    assert.equal(rep2.res.status, 200);

    const wb1 = XLSX.read(rep1.buffer, { type: "buffer" });
    const wb2 = XLSX.read(rep2.buffer, { type: "buffer" });
    const codes1 = XLSX.utils.sheet_to_json(wb1.Sheets["Master Report"]).map((r) => r["Group Code"]);
    const codes2 = XLSX.utils.sheet_to_json(wb2.Sheets["Master Report"]).map((r) => r["Group Code"]);

    assert.ok(codes1.includes(grpMain));
    assert.ok(!codes1.includes(grpOrg2), "Org 1 report must never contain Org 2 group");
    assert.ok(codes2.includes(grpOrg2));
    assert.ok(!codes2.includes(grpMain), "Org 2 report must never contain Org 1 group");
    assert.equal(
      fs.existsSync(path.join(ROOT, "exports", `report_master_${testDate}.xlsx`)),
      false,
      "Master report must stream from memory without leaving shared disk file"
    );
  });

  it("hardens GET /webhook against Reflected XSS & unset token, and handles Express 5 body/query/ID fuzzing without 500s", async () => {
    // GET /webhook with HTML challenge must never return text/html
    const whBad = await api("/webhook?hub.mode=subscribe&hub.challenge=%3Cscript%3Ealert(1)%3C%2Fscript%3E");
    assert.equal(whBad.res.status, 403);
    if (process.env.VERIFY_TOKEN) {
      const whOk = await api(
        `/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(process.env.VERIFY_TOKEN)}&hub.challenge=%3Cscript%3Ealert(1)%3C%2Fscript%3E`
      );
      assert.equal(whOk.res.status, 200);
      assert.match(whOk.res.headers.get("content-type") || "", /^text\/plain/i);
    }

    // Malformed JSON -> 400 JSON (not HTML 500 stack trace) + nosniff header
    const badJson = await fetch(BASE + "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{malformed",
    });
    assert.equal(badJson.status, 400);
    assert.match(badJson.headers.get("content-type") || "", /application\/json/i);
    assert.equal(badJson.headers.get("x-content-type-options"), "nosniff");

    // Empty body (req.body === undefined) on POST /api/groups, PUT /api/groups/:code, POST /api/settings/password
    const emptyGrp = await fetch(BASE + "/api/groups", {
      method: "POST",
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(emptyGrp.status, 400);

    const emptyPutGrp = await fetch(BASE + `/api/groups/${grpMain}`, {
      method: "PUT",
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(emptyPutGrp.status, 400);

    const emptyPw = await fetch(BASE + "/api/settings/password", {
      method: "POST",
      headers: { "x-auth-token": adminToken },
    });
    assert.equal(emptyPw.status, 400);

    // Non-string password on /api/login must return 400/401 uniformly (never 500 bcryptjs TypeError!)
    for (const badPw of [12345, ["a", "b", "c", "d"], { toString: null }]) {
      const rExisting = await api("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "agent", identifier: `ext_agt_${suffix}`, password: badPw }),
      });
      assert.ok([400, 401].includes(rExisting.res.status), `Got ${rExisting.res.status} for non-string login password`);
    }

    // Query-array pollution (?date=a&date=b) and impossible calendar dates (2026-02-30, 2026-99-99) -> 400 (never 500!)
    const dateEndpoints = [
      "/api/dashboard/sessions?date=2026-12-20&date=2026-12-21",
      "/api/dashboard/sessions?date=2026-02-30",
      `/api/dashboard/groups/${grpMain}/slot-detail?date=2026-99-99`,
      `/api/dashboard/groups/${grpMain}/stats?date=bad-date`,
      "/api/dashboard/analytics?date=2026-12-20&date=2026-12-21",
      "/api/sessions/raw?date=2026-12-20&date=2026-12-21",
      "/api/slot-results?date=2026-02-30",
      "/api/slot-results?date=2026-99-99",
      "/api/reports/kl-summary?from=2026-02-30&to=2026-12-20",
      "/api/report/date/not-a-date",
      `/api/agents/${agtId}?date=2026-99-99`,
      `/api/managers/${mgrId}?date=2026-99-99`,
    ];
    for (const ep of dateEndpoints) {
      const r = await api(ep, { headers: { "x-auth-token": adminToken } });
      assert.equal(r.res.status, 400, `Expected 400 on ${ep}, got ${r.res.status}: ${JSON.stringify(r.body)}`);
    }

    // INT4 overflow / float / NaN route IDs -> 400 or 404 JSON (never 500!)
    const idEndpoints = [
      "/api/sessions/9999999999999999/validation",
      "/api/sessions/1.5/validation",
      "/api/sessions/9999999999999999/final-bill",
      "/api/sessions/9999999999999999/validated-excel",
      "/api/sessions/9999999999999999/bill/view",
      "/api/dashboard/sessions/9999999999999999",
      "/api/download/9999999999999999",
      "/api/agents/9999999999999999",
      "/api/managers/9999999999999999",
    ];
    for (const ep of idEndpoints) {
      const r = await api(ep, { headers: { "x-auth-token": adminToken } });
      assert.ok([400, 404].includes(r.res.status), `Expected 400/404 on ${ep}, got ${r.res.status}`);
      assert.match(r.res.headers.get("content-type") || "", /application\/json/i);
    }
  });

  it("runs concurrent 10-SI validation race, Na billing guard, .xlsx extension match, and cache invalidation", async () => {
    const sid = await db.createSession(grpMain, "8PM", `9186600${suffix}`, testDate);
    await db.markSessionEnding(sid);
    await db.completeExport(sid, "");

    // Upload a .xlsx (macro-free) model file with 10 SIs
    const rawRows = Array.from({ length: 10 }, (_, idx) => [
      idx + 1,
      `Bet #${idx + 1}`,
      0.98,
      "A",
      String(idx % 10),
      12,
      1,
    ]);
    const xlsxBuf = makeBillBuffer({ rawRows, bookType: "xlsx" });
    const up = await uploadMultipart(
      `/api/sessions/${sid}/model-excel`,
      mgrToken,
      xlsxBuf,
      `${sid}_${grpMain}_${testDate}_8PM_BILL.xlsx`
    );
    assert.equal(up.res.status, 200);
    assert.equal(up.body.totalSi, 10);

    // Reject overflow/negative/excessive rows on PUT /validation/:siNo
    const badOverflow = await api(`/api/sessions/${sid}/validation/1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ rows: [{ board: "A", no: "2", price: 12, set: "9".repeat(320) }] }),
    });
    assert.equal(badOverflow.res.status, 400);

    const badNegNa = await api(`/api/sessions/${sid}/validation/1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ confirmNa: true, rows: [{ board: "A", no: "Na", price: 12, set: -50 }] }),
    });
    assert.equal(badNegNa.res.status, 400);

    const tooManyRows = await api(`/api/sessions/${sid}/validation/1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({
        rows: Array.from({ length: 505 }, () => ({ board: "A", no: "1", price: 12, set: 1 })),
      }),
    });
    assert.equal(tooManyRows.res.status, 400);

    // Fire all 10 SI approvals IN PARALLEL (SI #1 includes a confirmed Na row alongside a real bet)
    const approvals = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => {
        const siNo = idx + 1;
        const rows =
          siNo === 1
            ? [
                { board: "A", no: "2", price: 12, set: 1 },
                { board: "ABC", no: "Na", price: 60, set: 99 }, // Confirmed Na must NOT bill 99 sets!
              ]
            : [{ board: "A", no: "2", price: 12, set: 1 }];
        return api(`/api/sessions/${sid}/validation/${siNo}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
          body: JSON.stringify({ rows, confirmNa: true }),
        });
      })
    );
    for (const a of approvals) {
      assert.equal(a.res.status, 200);
    }

    // Set slot result "1234" -> digitA = "2" -> all 10 real bets win (qty=10, tRate=104, prize=1000), Na bet contributes 0!
    await api("/api/slot-results", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ date: testDate, slot: "8PM", result: "1234" }),
    });

    const bill = await api(`/api/sessions/${sid}/final-bill`, {
      headers: { "x-auth-token": agtToken },
    });
    assert.equal(bill.res.status, 200);
    assert.equal(bill.body.isValidated, true);
    assert.equal(bill.body.approvedSi, 10);
    assert.equal(bill.body.report.subTotal.qty, 10, "Confirmed Na row must not add to qty");
    assert.equal(bill.body.report.subTotal.tRate, 104);
    assert.equal(bill.body.report.subTotal.prize, 1000);

    // Download Validated workbook -> since source was .xlsx, filename & MIME must be .xlsx!
    const dl1 = await api(`/api/sessions/${sid}/validated-excel`, {
      headers: { "x-auth-token": mgrToken },
    });
    assert.equal(dl1.res.status, 200);
    assert.match(dl1.res.headers.get("content-disposition") || "", /_VALIDATED\.xlsx"/);
    const wb1 = XLSX.read(dl1.buffer, { type: "buffer" });
    assert.equal(wb1.Sheets.Final_Output.K4?.v, "1234");
    assert.equal(wb1.Sheets.Final_Output.N22?.v, 1000);

    // Change slot result to "9000" -> cache must invalidate and next download must reflect K4="9000", Prize=0
    await api("/api/slot-results", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-auth-token": mgrToken },
      body: JSON.stringify({ date: testDate, slot: "8PM", result: "9000" }),
    });
    const dl2 = await api(`/api/sessions/${sid}/validated-excel`, {
      headers: { "x-auth-token": mgrToken },
    });
    assert.equal(dl2.res.status, 200);
    const wb2 = XLSX.read(dl2.buffer, { type: "buffer" });
    assert.equal(wb2.Sheets.Final_Output.K4?.v, "9000");
    assert.equal(wb2.Sheets.Final_Output.N22?.v, 0);
  });
});
