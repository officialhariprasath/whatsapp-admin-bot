const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const JSZip = require("jszip");
const XLSX = require("xlsx");

const {
  VALID_BOARDS,
  TICKET_KEYS,
  DEFAULT_RATE_CONFIG,
  vbaVal,
  extractResult4D,
  parseFilenameMeta,
  parseModelWorkbook,
  calculateKlReport,
  buildEditedJsonString,
  buildValidatedWorkbook,
  aggregateKlReports,
  buildKlSummaryWorkbook,
  siAccuracy,
} = require("../kl-engine");

const TEMPLATE_PATH = path.join(__dirname, "..", "template_excel", "lottery_output.xlsm");
const SAMPLE_BILL_PATH = "c:\\Users\\Hari\\Downloads\\28_BILL_CHECKV2_2026-12-20_8PM_BILL.xlsm";

/**
 * Helper to synthesize a Kaggle-style *_BILL.xlsm buffer from the real template
 * (including vertical merges on A/B/C, mixed string/number cells, and optional logs).
 */
function makeSyntheticBillBuffer({ rawRows = [], merges = [], validationLog = [], editedLog = [] } = {}) {
  const wb = XLSX.readFile(TEMPLATE_PATH, { bookVBA: true, cellStyles: true });
  const rawAoA = [["SI.NO", "Input", "Confidence", "board", "no", "price", "set"], ...rawRows];
  const wsRaw = XLSX.utils.aoa_to_sheet(rawAoA);
  // Ensure column E ('no') cells stay string when passed as string (preserving leading zeros)
  for (let r = 0; r < rawRows.length; r++) {
    const valNo = rawRows[r][4];
    if (typeof valNo === "string") {
      const ref = XLSX.utils.encode_cell({ r: r + 1, c: 4 });
      wsRaw[ref] = { t: "s", v: valNo };
    }
    const valPrice = rawRows[r][5];
    if (typeof valPrice === "string") {
      const ref = XLSX.utils.encode_cell({ r: r + 1, c: 5 });
      wsRaw[ref] = { t: "s", v: valPrice };
    }
    const valSet = rawRows[r][6];
    if (typeof valSet === "string") {
      const ref = XLSX.utils.encode_cell({ r: r + 1, c: 6 });
      wsRaw[ref] = { t: "s", v: valSet };
    }
  }
  if (merges.length) wsRaw["!merges"] = merges;
  wb.Sheets.Raw_Output = wsRaw;

  if (validationLog.length) {
    wb.Sheets.Validation_Log = XLSX.utils.aoa_to_sheet([
      ["SI.No", "Input", "Output_JSON"],
      ...validationLog,
    ]);
  }
  if (editedLog.length) {
    wb.Sheets.Edited_Output = XLSX.utils.aoa_to_sheet([
      ["SI.No", "Input", "Edited_JSON "],
      ...editedLog,
    ]);
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
}

describe("kl-engine: constants & vbaVal coercion", () => {
  it("exports exact 12 boards and 16 ticket rows in template order", () => {
    assert.deepEqual(VALID_BOARDS, [
      "A", "B", "C", "AB", "BC", "AC", "ABC",
      "DABC", "1DALL", "2DALL", "3DBox", "4DBox",
    ]);
    assert.equal(TICKET_KEYS.length, 16);
    assert.equal(DEFAULT_RATE_CONFIG.rates["1D"], 10.4);
    assert.equal(DEFAULT_RATE_CONFIG.rates["3D_30"], 25);
    assert.equal(DEFAULT_RATE_CONFIG.rates["3D_60"], 50);
    assert.equal(DEFAULT_RATE_CONFIG.rates["4D_20"], 13);
    assert.equal(DEFAULT_RATE_CONFIG.rates["4D_100"], 86);
  });

  it("coerces numbers, numeric strings, whitespace, and Na exactly like VBA Val()", () => {
    assert.equal(vbaVal(60), 60);
    assert.equal(vbaVal("10"), 10);
    assert.equal(vbaVal("  10.4 "), 10.4);
    assert.equal(vbaVal(" 10 5 "), 105);
    assert.equal(vbaVal("+ 12"), 12);
    assert.equal(vbaVal("3set"), 3);
    assert.equal(vbaVal("Na"), 0);
    assert.equal(vbaVal(""), 0);
    assert.equal(vbaVal(null), 0);
    assert.equal(vbaVal(undefined), 0);
    assert.equal(vbaVal(NaN), 0);
  });

  it("extracts last 4 digits of draw result preserving leading zeros", () => {
    assert.equal(extractResult4D("0428"), "0428");
    assert.equal(extractResult4D("0007"), "0007");
    assert.equal(extractResult4D("WL 0428"), "0428");
    assert.equal(extractResult4D("AB-1997"), "1997");
    assert.equal(extractResult4D("428"), null);
    assert.equal(extractResult4D(""), null);
    assert.equal(extractResult4D("12A4"), null);
  });

  it("parses Kaggle & bot filenames safely", () => {
    assert.deepEqual(parseFilenameMeta("28_BILL_CHECKV2_2026-12-20_8PM_BILL.xlsm"), {
      sessionId: 28,
      groupCode: "BILL_CHECKV2",
      date: "2026-12-20",
      slot: "8PM",
      isBill: true,
    });
    assert.deepEqual(parseFilenameMeta("12_BH-817-DEAR_2026-12-02_1PM.xlsm"), {
      sessionId: 12,
      groupCode: "BH-817-DEAR",
      date: "2026-12-02",
      slot: "1PM",
      isBill: false,
    });
    assert.equal(parseFilenameMeta("random_name.xlsm"), null);
  });
});

describe("kl-engine: Calculate_KL_Report exact VBA parity", () => {
  it("returns zeroed rows and hasResult=false when result has < 4 digits", () => {
    const res = calculateKlReport([{ board: "A", no: "2", price: 12, set: 5 }], "");
    assert.equal(res.hasResult, false);
    assert.equal(res.subTotal.qty, 0);
    assert.equal(res.subTotal.prize, 0);
  });

  it("handles 1D, 1DALL (including repeated digits in result), 2D, and 2DALL with leading zeros", () => {
    // Result 0777 -> D=0, A=7, B=7, C=7; AB=77, BC=77, AC=77
    const r1 = calculateKlReport(
      [
        { board: "A", no: "7", price: 12, set: 2 },      // qty 2, prize 200
        { board: "1DALL", no: "7", price: 12, set: 3 },  // qty 9, wins A+B+C -> 3*100*3 = 900
        { board: "2DALL", no: "77", price: 12, set: 1 }, // qty 3, wins AB+BC+AC -> 3*1000*1 = 3000
        { board: "A", no: "7", price: 9, set: 10 },      // price 9 outside 10.4..13 -> ignored!
      ],
      "0777"
    );
    const row1d = r1.rows.find((r) => r.ticket === "1D");
    const row2d = r1.rows.find((r) => r.ticket === "2D");
    assert.equal(row1d.qty, 11);
    assert.equal(row1d.prize, 1100);
    assert.equal(row2d.qty, 3);
    assert.equal(row2d.prize, 3000);

    // Leading zero 2D check: Result 1004 -> D=1, A=0, B=0, C=4 -> BC="04", AB="00", AC="04"
    const r2 = calculateKlReport(
      [
        { board: "BC", no: "04", price: 10.4, set: 2 }, // wins 2000
        { board: "BC", no: "4", price: 12, set: 2 },    // "4" !== "04" -> 0
      ],
      "WL 1004"
    );
    const r2Row = r2.rows.find((r) => r.ticket === "2D");
    assert.equal(r2Row.qty, 4);
    assert.equal(r2Row.prize, 2000);
  });

  it("handles all 4 3D bands, cascading If..ElseIf priority, silent gaps, and 3DBox unique permutations", () => {
    // Result 9234 -> ABC=234, BC=34, C=4
    const res = calculateKlReport(
      [
        { board: "ABC", no: "234", price: 10, set: 2 },   // 3D_10 fullWin 5000*2=10000 (NOT +bcWin!)
        { board: "ABC", no: "934", price: 25, set: 1 },   // 3D_25 bcWin 1000
        { board: "ABC", no: "994", price: 35, set: 3 },   // 3D_30 cWin 50*3=150
        { board: "ABC", no: "234", price: 45, set: 5 },   // GAP (41..50) -> silently ignored!
        { board: "3DBox", no: "432", price: 60, set: 1 }, // 6 perms: 234->30000, 324->100 (ends in 4) = 30100
        { board: "3DBox", no: "224", price: 60, set: 2 }, // 3 unique perms (224,242,422): 224 ends in 4 -> 100*2=200; qty=3*2=6
        { board: "3DBox", no: "444", price: 60, set: 1 }, // 1 unique perm (444): ends in 4 -> 100; qty=1
      ],
      "9234"
    );
    const byKey = Object.fromEntries(res.rows.map((r) => [r.ticket, r]));
    assert.deepEqual({ q: byKey["3D_10"].qty, p: byKey["3D_10"].prize }, { q: 2, p: 10000 });
    assert.deepEqual({ q: byKey["3D_25"].qty, p: byKey["3D_25"].prize }, { q: 1, p: 1000 });
    assert.deepEqual({ q: byKey["3D_30"].qty, p: byKey["3D_30"].prize }, { q: 3, p: 150 });
    assert.deepEqual({ q: byKey["3D_60"].qty, p: byKey["3D_60"].prize }, { q: 0, p: 0 });
    assert.deepEqual({ q: byKey["3D_Box60"].qty, p: byKey["3D_Box60"].prize }, { q: 13, p: 30400 });
  });

  it("handles all 3 4D bands, cascading priority, silent gaps, and 4DBox unique permutation counts", () => {
    // Result 1234 -> DABC=1234, ABC=234, BC=34, C=4
    const res = calculateKlReport(
      [
        { board: "DABC", no: "1234", price: 25, set: 1 },  // 4D_20 full 100000
        { board: "DABC", no: "9234", price: 25, set: 1 },  // 4D_20 abcWin=0!
        { board: "DABC", no: "9234", price: 50, set: 2 },  // 4D_60 abcWin=5000*2=10000
        { board: "DABC", no: "9934", price: 100, set: 1 }, // 4D_100 bcWin=1000
        { board: "DABC", no: "9994", price: 120, set: 3 }, // 4D_100 cWin=100*3=300
        { board: "DABC", no: "1234", price: 70, set: 5 },  // GAP (61..84) -> ignored!
        { board: "4DBox", no: "1235", price: 20, set: 1 }, // 24 unique perms
        { board: "4DBox", no: "1123", price: 20, set: 1 }, // 12 unique perms
        { board: "4DBox", no: "1122", price: 20, set: 1 }, // 6 unique perms
        { board: "4DBox", no: "1112", price: 20, set: 1 }, // 4 unique perms
        { board: "4DBox", no: "1111", price: 20, set: 1 }, // 1 unique perm
      ],
      "1234"
    );
    const byKey = Object.fromEntries(res.rows.map((r) => [r.ticket, r]));
    assert.deepEqual({ q: byKey["4D_20"].qty, p: byKey["4D_20"].prize }, { q: 2, p: 100000 });
    assert.deepEqual({ q: byKey["4D_60"].qty, p: byKey["4D_60"].prize }, { q: 2, p: 10000 });
    assert.deepEqual({ q: byKey["4D_100"].qty, p: byKey["4D_100"].prize }, { q: 4, p: 1300 });
    assert.equal(byKey["4D_Box20"].qty, 24 + 12 + 6 + 4 + 1);
  });
});

describe("kl-engine: parseModelWorkbook & buildValidatedWorkbook round-trip", () => {
  it("rejects non-Excel buffers, workbooks missing Raw_Output, and unprocessed raw Bot .xlsm files", () => {
    assert.throws(() => parseModelWorkbook(Buffer.from("not a zip")), /Invalid Excel/i);
    const badWb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(badWb, XLSX.utils.aoa_to_sheet([["A"]]), "Other");
    const badBuf = XLSX.write(badWb, { type: "buffer", bookType: "xlsx" });
    assert.throws(() => parseModelWorkbook(badBuf), /Raw_Output/i);

    // Unprocessed Bot .xlsm: SI.NO + Input filled, cols C..G empty -> must throw!
    const rawBotBuf = makeSyntheticBillBuffer({
      rawRows: [
        [1, "ABC 123", null, null, null, null, null],
        [2, "BC 45", null, null, null, null, null],
      ],
    });
    assert.throws(() => parseModelWorkbook(rawBotBuf), /Unprocessed Bot Excel/i);
  });

  it("parses merged SI blocks, string price/set, Tamil text, leading zeros, Na blocks, and existing Validation_Log", () => {
    const buf = makeSyntheticBillBuffer({
      rawRows: [
        [1, "ஆல் 04 40 /2s_x000D_\nline2", "Na", "2DALL", "04", "12", "2"],
        [null, null, null, "2DALL", "40", 12, "2"],
        [2, "broken msg", "Na", "Na", "Na", "Na", "Na"],
        [3, "Ac 05", 0.94, "AC", "05", 12, 1],
        [null, null, null, null, null, null, null], // trailing blank row
      ],
      merges: [
        { s: { r: 1, c: 0 }, e: { r: 2, c: 0 } },
        { s: { r: 1, c: 1 }, e: { r: 2, c: 1 } },
      ],
      validationLog: [
        [3, "Ac 05", '[{"board":"AC","no":"05","price":12,"set":5}]'],
      ],
      editedLog: [
        [3, "Ac 05", '[{"board":"AC","no":"05","price":12,"set":5}]'],
      ],
    });

    const parsed = parseModelWorkbook(buf);
    assert.equal(parsed.siBlocks.length, 3);
    assert.equal(parsed.siBlocks[0].si_no, 1);
    assert.equal(parsed.siBlocks[0].input_text, "ஆல் 04 40 /2s\nline2");
    assert.equal(parsed.siBlocks[0].has_na, false);
    assert.deepEqual(parsed.siBlocks[0].raw_rows, [
      { board: "2DALL", no: "04", price: 12, set: 2 },
      { board: "2DALL", no: "40", price: 12, set: 2 },
    ]);

    assert.equal(parsed.siBlocks[1].si_no, 2);
    assert.equal(parsed.siBlocks[1].has_na, true);

    assert.equal(parsed.resumeLogMap.has(3), true);
    assert.deepEqual(parsed.resumeLogMap.get(3), [{ board: "AC", no: "05", price: 12, set: 5 }]);
    assert.equal(parsed.editedLogSet.has(3), true);
  });

  it("writes a complete Validated .xlsm preserving VBA, leading zeros, logs, and KL Report cells", async () => {
    const srcBuf = makeSyntheticBillBuffer({
      rawRows: [
        [1, "Bc 04 2set", "Na", "BC", "04", 12, 2],
        [2, "off", "Na", "Na", "Na", "Na", "Na"],
      ],
    });
    const siItems = [
      {
        si_no: 1,
        input_text: "Bc 04 2set",
        is_approved: true,
        was_edited: false,
        approved_rows: [{ board: "BC", no: "04", price: 12, set: 2 }],
      },
      {
        si_no: 2,
        input_text: "off",
        is_approved: true,
        was_edited: true,
        approved_rows: [], // 0-row approved non-bet message!
      },
    ];
    const report = calculateKlReport(siItems[0].approved_rows, "0004");
    const outBuf = await buildValidatedWorkbook(srcBuf, {
      groupCode: "BA123",
      resultRaw: "0004",
      siItems,
      report,
    });

    const z = await JSZip.loadAsync(outBuf);
    assert.ok(z.file("xl/vbaProject.bin"), "VBA macros preserved");
    if (z.file("xl/tables/table1.xml")) {
      const tblXml = await z.file("xl/tables/table1.xml").async("string");
      assert.match(tblXml, /ref="A1:E2"/, "table1.xml range synced to Final_Output rows");
    }

    const wb = XLSX.read(outBuf, { type: "buffer", cellFormula: true });
    const fin = wb.Sheets.Final_Output;
    assert.equal(fin.A2.v, 1);
    assert.equal(fin.B2.v, "BC");
    assert.equal(fin.C2.v, "04", "Leading zero preserved on Final_Output!C2");
    assert.equal(fin.C2.t, "s");
    assert.equal(fin.K3.v, "BA123");
    assert.equal(String(fin.K4.v), "0004", "Leading zeros preserved on Final_Output!K4");
    assert.equal(fin.L7.v, 2);
    assert.equal(fin.N7.v, 2000);
    assert.equal(fin.L22.f, "SUM(L6:L21)");
    assert.equal(fin.N22.v, 2000);

    const vlog = wb.Sheets.Validation_Log;
    assert.equal(vlog.A2.v, 1);
    assert.equal(vlog.C2.v, buildEditedJsonString([{ board: "BC", no: "04", price: 12, set: 2 }]));
    assert.equal(vlog.A3.v, 2);
    assert.equal(vlog.C3.v, "[]");

    const elog = wb.Sheets.Edited_Output;
    assert.equal(elog.A2.v, 2, "Only edited SI #2 appears in Edited_Output");
    assert.equal(elog.C2.v, "[]");
    assert.equal(elog.A3, undefined);
  });

  it("matches golden output on real 28_BILL_CHECKV2_2026-12-20_8PM_BILL.xlsm when present", (t) => {
    if (!fs.existsSync(SAMPLE_BILL_PATH)) {
      t.skip("Sample file not present on this machine");
      return;
    }
    const buf = fs.readFileSync(SAMPLE_BILL_PATH);
    const parsed = parseModelWorkbook(buf);
    assert.equal(parsed.siBlocks.length, 71);
    const allRows = parsed.siBlocks.flatMap((b) => b.raw_rows);
    assert.equal(allRows.length, 320);

    const report = calculateKlReport(allRows, "1997");
    assert.equal(report.hasResult, true);
    const byKey = Object.fromEntries(report.rows.map((r) => [r.ticket, r]));
    assert.deepEqual(byKey["1D"], { ticket: "1D", rate: 10.4, qty: 730, tRate: 7592, prize: 2000, balance: 5592 });
    assert.deepEqual(byKey["2D"], { ticket: "2D", rate: 10.4, qty: 502, tRate: 5220.8, prize: 10000, balance: -4779.2 });
    assert.deepEqual(byKey["3D_10"], { ticket: "3D_10", rate: 8.5, qty: 37, tRate: 314.5, prize: 0, balance: 314.5 });
    assert.deepEqual(byKey["3D_25"], { ticket: "3D_25", rate: 20, qty: 25, tRate: 500, prize: 0, balance: 500 });
    assert.deepEqual(byKey["3D_30"], { ticket: "3D_30", rate: 25, qty: 42, tRate: 1050, prize: 250, balance: 800 });
    assert.deepEqual(byKey["3D_60"], { ticket: "3D_60", rate: 50, qty: 53, tRate: 2650, prize: 400, balance: 2250 });
    assert.deepEqual(byKey["3D_Box30"], { ticket: "3D_Box30", rate: 25, qty: 15, tRate: 375, prize: 150, balance: 225 });
    assert.deepEqual(byKey["3D_Box60"], { ticket: "3D_Box60", rate: 50, qty: 9, tRate: 450, prize: 0, balance: 450 });
    assert.deepEqual(byKey["4D_20"], { ticket: "4D_20", rate: 13, qty: 1, tRate: 13, prize: 0, balance: 13 });
    assert.deepEqual(byKey["4D_60"], { ticket: "4D_60", rate: 45, qty: 5, tRate: 225, prize: 0, balance: 225 });
    assert.deepEqual(byKey["4D_100"], { ticket: "4D_100", rate: 86, qty: 5, tRate: 430, prize: 500000, balance: -499570 });
    assert.deepEqual(report.subTotal, {
      qty: 1424,
      tRate: 18820.3,
      prize: 512800,
      balance: -493979.7,
    });
  });

  it("aggregates multiple sessions into Admin KL Summary (excluding in_progress from P&L) and exports a 3-sheet .xlsx workbook", () => {
    const r1 = calculateKlReport([{ board: "BC", no: "04", price: 12, set: 2 }], "0004");
    const r2 = calculateKlReport([{ board: "A", no: "0", price: 12, set: 5 }], "0004");
    const rPartial = calculateKlReport([{ board: "A", no: "0", price: 12, set: 99 }], "0004");
    const summary = aggregateKlReports([
      {
        sessionId: 10,
        date: "2026-12-20",
        slot: "8PM",
        groupCode: "G1",
        groupName: "Group One",
        result4d: "0004",
        totalSi: 5,
        approvedSi: 5,
        editedSi: 1,
        status: "validated",
        report: r1,
      },
      {
        sessionId: 11,
        date: "2026-12-20",
        slot: "8PM",
        groupCode: "G2",
        groupName: "Group Two",
        result4d: "0004",
        totalSi: 3,
        approvedSi: 3,
        editedSi: 0,
        status: "validated",
        report: r2,
      },
      {
        sessionId: 12,
        date: "2026-12-20",
        slot: "8PM",
        groupCode: "G3",
        groupName: "Group Three",
        result4d: "0004",
        totalSi: 10,
        approvedSi: 2,
        editedSi: 0,
        status: "in_progress",
        report: rPartial,
      },
    ]);
    assert.equal(summary.overall.totalSessions, 3);
    assert.equal(summary.overall.validatedSessions, 2);
    assert.equal(summary.overall.qty, 7, "in_progress session must not pollute validated org P&L");
    assert.equal(summary.overall.tRate, 72.8);
    assert.equal(summary.overall.prize, 2500);
    assert.equal(summary.overall.balance, -2427.2);
    assert.equal(summary.bySlot.length, 1);
    assert.equal(summary.bySlot[0].slot, "8PM");
    assert.equal(summary.bySlot[0].qty, 7);

    const xlsxBuf = buildKlSummaryWorkbook(summary);
    const wb = XLSX.read(xlsxBuf, { type: "buffer" });
    assert.deepEqual(wb.SheetNames, ["Summary_By_Group", "Summary_By_Ticket", "Slot_Breakdown"]);

    assert.equal(summary.bySession[0].correctSi, 4);
    assert.equal(summary.bySession[0].accuracyPct, 80);
    assert.equal(summary.bySession[1].accuracyPct, 100);
    assert.equal(summary.overall.reviewedSi, 10, "accuracy counts every approved SI, including in-progress sessions");
    assert.equal(summary.overall.correctSi, 9);
    assert.equal(summary.overall.editedSi, 1);
    assert.equal(summary.overall.accuracyPct, 90);

    const groupSheet = XLSX.utils.sheet_to_json(wb.Sheets.Summary_By_Group, { header: 1 });
    const header = groupSheet[0];
    assert.equal(groupSheet[1][header.indexOf("Correct SI")], 4);
    assert.equal(groupSheet[1][header.indexOf("Accuracy %")], 80);
    assert.equal(groupSheet[1][header.indexOf("Result")], "0004", "Result stays text with leading zeros");
    const totalRow = groupSheet[groupSheet.length - 1];
    assert.equal(totalRow[0], "TOTAL");
    assert.equal(totalRow[header.indexOf("Accuracy %")], 90);
    assert.equal(totalRow[header.indexOf("Qty")], 7);
  });

  it("siAccuracy: correct = approved without edits; % of reviewed SIs", () => {
    assert.deepEqual(siAccuracy({ approvedSi: 50, editedSi: 4 }), { reviewed: 50, edited: 4, correct: 46, percent: 92 });
    assert.equal(siAccuracy({ approvedSi: 3, editedSi: 1 }).percent, 66.7, "one decimal");
    assert.equal(siAccuracy({ approvedSi: 0, editedSi: 0 }).percent, null, "nothing reviewed yet -> no %");
    assert.equal(siAccuracy({}).percent, null);
    assert.deepEqual(siAccuracy({ approvedSi: 2, editedSi: 5 }), { reviewed: 2, edited: 2, correct: 0, percent: 0 }, "edited can never exceed approved");
    assert.equal(siAccuracy({ approvedSi: "7", editedSi: "0" }).percent, 100, "numeric strings from PG");
    assert.equal(siAccuracy({ approvedSi: -3, editedSi: -1 }).percent, null, "negative counts treated as zero");
  });
});
