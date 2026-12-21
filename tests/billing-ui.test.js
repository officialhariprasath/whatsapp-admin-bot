const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  formatBillNumber,
  renderKlBillCardHtml,
} = require("../public/final-bill");

const {
  computeValidationFilterCounts,
  filterValidationItems,
  canAdvanceNextSi,
  expectedDigitsForBoard,
  renderSessionBillingActionsHtml,
  todayIndiaIso,
} = require("../public/validation-modal");

describe("billing-ui: Final Bill card rendering", () => {
  it("formats numbers cleanly without floating-point noise", () => {
    assert.equal(formatBillNumber(18820.300000000003), "18,820.3");
    assert.equal(formatBillNumber(-493979.7), "-493,979.7");
    assert.equal(formatBillNumber(0), "0");
  });

  it("renders all 16 KL Report rows, group/slot/date, leading-zero result, and Sub Total", () => {
    const html = renderKlBillCardHtml({
      sessionId: 28,
      groupCode: "BILL_CHECKV2",
      date: "2026-12-20",
      slot: "8PM",
      hasResult: true,
      result4d: "0042",
      isValidated: true,
      isPreview: false,
      report: {
        rows: [
          { ticket: "1D", rate: 10.4, qty: 10, tRate: 104, prize: 100, balance: 4 },
          { ticket: "2D", rate: 10.4, qty: 5, tRate: 52, prize: 1000, balance: -948 },
        ],
        subTotal: { qty: 15, tRate: 156, prize: 1100, balance: -944 },
      },
    });
    assert.match(html, /KL Report/);
    assert.match(html, /BILL_CHECKV2/);
    assert.match(html, /0042/, "Leading-zero draw result must render intact");
    assert.match(html, /Sub Total/);
    assert.match(html, /-948/);
  });

  it("shows Awaiting Draw Result badge when slot result has not been entered yet", () => {
    const html = renderKlBillCardHtml({
      sessionId: 29,
      groupCode: "BA100",
      date: "2026-12-20",
      slot: "1PM",
      hasResult: false,
      result4d: null,
      isValidated: true,
      report: { rows: [], subTotal: { qty: 0, tRate: 0, prize: 0, balance: 0 } },
    });
    assert.match(html, /Awaiting Draw Result/i);
  });
});

describe("billing-ui: RunValidation state rules & role action buttons", () => {
  const sampleItems = [
    { si_no: 1, is_approved: true, was_edited: false, has_na: false, raw_rows: [] },
    { si_no: 2, is_approved: false, was_edited: false, has_na: true, raw_rows: [] },
    { si_no: 3, is_approved: true, was_edited: true, has_na: false, raw_rows: [] },
  ];

  it("computes accurate filter counts and filters SI items", () => {
    const counts = computeValidationFilterCounts(sampleItems);
    assert.deepEqual(counts, { all: 3, unapproved: 1, na: 1, edited: 1 });
    assert.deepEqual(filterValidationItems(sampleItems, "unapproved").map((x) => x.si_no), [2]);
    assert.deepEqual(filterValidationItems(sampleItems, "na").map((x) => x.si_no), [2]);
    assert.deepEqual(filterValidationItems(sampleItems, "edited").map((x) => x.si_no), [3]);
  });

  it("enforces strict Next gating (only allowed when current SI is approved) and board digit lengths", () => {
    assert.equal(canAdvanceNextSi(sampleItems[1], false), false, "Unapproved SI blocks Next");
    assert.equal(canAdvanceNextSi(sampleItems[0], true), false, "Active unsaved edit blocks Next");
    assert.equal(canAdvanceNextSi(sampleItems[0], false), true, "Approved SI outside edit mode allows Next");

    assert.equal(expectedDigitsForBoard("A"), 1);
    assert.equal(expectedDigitsForBoard("2DALL"), 2);
    assert.equal(expectedDigitsForBoard("3DBox"), 3);
    assert.equal(expectedDigitsForBoard("DABC"), 4);
  });

  it("renders role-scoped session billing buttons (Agent sees Final Bill only, never Upload/Validate/Excel)", () => {
    const validatedSession = {
      id: 50,
      status: "excel_ready",
      has_excel: true,
      has_model_excel: true,
      total_si: 10,
      approved_si: 10,
      is_validated: true,
      slot_result: "1997",
    };

    const adminHtml = renderSessionBillingActionsHtml(validatedSession, { role: "admin" });
    assert.match(adminHtml, /data-bill-action="validate"/);
    assert.match(adminHtml, /data-bill-action="validated-excel"/);
    assert.match(adminHtml, /data-bill-action="final-bill"/);
    assert.match(adminHtml, /data-bill-action="model-upload"/, "Re-upload stays accessible even after validation");

    const agentHtml = renderSessionBillingActionsHtml(validatedSession, { role: "agent" });
    assert.match(agentHtml, /data-bill-action="final-bill"/);
    assert.match(agentHtml, /data-bill-action="final-bill-png"/);
    assert.doesNotMatch(agentHtml, /validate|model-upload|validated-excel/i);

    // Before slot result is entered, Agent does NOT get a 0-value Bill PNG download button
    const agentNoRes = renderSessionBillingActionsHtml(
      { ...validatedSession, slot_result: null },
      { role: "agent" }
    );
    assert.match(agentNoRes, /data-bill-action="final-bill"/);
    assert.doesNotMatch(agentNoRes, /data-bill-action="final-bill-png"/);
  });

  it("computes Asia/Kolkata YYYY-MM-DD accurately across IST midnight boundary", () => {
    // 2026-12-20T19:00:00Z == 2026-12-21 00:30:00 IST
    assert.equal(todayIndiaIso(new Date("2026-12-20T19:00:00Z")), "2026-12-21");
  });
});
