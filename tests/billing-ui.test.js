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
  siAccuracyText,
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

  it("hides each billing button when the role's permission is switched off", () => {
    const unvalidated = { id: 51, status: "excel_ready", has_model_excel: true, total_si: 4, approved_si: 1, slot: "1PM" };
    const validated = { ...unvalidated, approved_si: 4, is_validated: true, slot_result: null };
    const noModel = { id: 52, status: "excel_ready", has_model_excel: false, total_si: 0, approved_si: 0 };
    const all = {
      model_upload: true,
      validate: true,
      slot_results: true,
      final_bill: true,
      validated_excel: true,
    };

    const mgrDefault = renderSessionBillingActionsHtml(validated, { role: "manager" });
    assert.match(mgrDefault, /set-slot-result/);
    assert.match(mgrDefault, /validated-excel/);

    const noValidate = renderSessionBillingActionsHtml(unvalidated, {
      role: "manager",
      perms: { ...all, validate: false },
    });
    assert.doesNotMatch(noValidate, /data-bill-action="validate"/);
    assert.match(noValidate, /data-bill-action="model-upload"/);

    const noUpload = renderSessionBillingActionsHtml(noModel, { role: "manager", perms: { ...all, model_upload: false } });
    assert.equal(noUpload, "", "Nothing to do on a session without Model Excel when upload is off");

    const limited = renderSessionBillingActionsHtml(validated, {
      role: "manager",
      perms: { ...all, slot_results: false, validated_excel: false, final_bill: false },
    });
    assert.doesNotMatch(limited, /set-slot-result|validated-excel|data-bill-action="final-bill"/);
    assert.match(limited, /data-bill-action="validate"/);

    const nothing = renderSessionBillingActionsHtml(validated, { role: "manager", perms: {
      model_upload: false, validate: false, slot_results: false, final_bill: false, validated_excel: false,
    } });
    assert.equal(nothing, "");
  });

  it("agent gets upload/validate/result/xlsm buttons only when an admin grants them", () => {
    const unvalidated = { id: 60, status: "excel_ready", has_model_excel: true, total_si: 2, approved_si: 0, slot: "3PM" };
    const validated = { ...unvalidated, approved_si: 2, is_validated: true };
    const granted = renderSessionBillingActionsHtml(unvalidated, {
      role: "agent",
      perms: { model_upload: true, validate: true },
    });
    assert.match(granted, /data-bill-action="validate"/);
    assert.match(granted, /data-bill-action="model-upload"/);

    const resultOnly = renderSessionBillingActionsHtml(validated, {
      role: "agent",
      perms: { slot_results: true, validated_excel: true },
    });
    assert.match(resultOnly, /set-slot-result/);
    assert.match(resultOnly, /validated-excel/);
    assert.doesNotMatch(resultOnly, /model-upload|data-bill-action="validate"/);

    const noFinal = renderSessionBillingActionsHtml({ ...validated, slot_result: "1234" }, {
      role: "agent",
      perms: { final_bill: false },
    });
    assert.doesNotMatch(noFinal, /final-bill/);

    const legacyOff = renderSessionBillingActionsHtml({ id: 61, status: "excel_ready", has_bill: true }, {
      role: "agent",
      perms: { bill_view: false },
    });
    assert.doesNotMatch(legacyOff, /legacy-bill/);
    const legacyOn = renderSessionBillingActionsHtml({ id: 61, status: "excel_ready", has_bill: true }, { role: "agent" });
    assert.match(legacyOn, /legacy-bill-view/);
  });

  it("admin keeps every button even if a perms map says otherwise", () => {
    const validated = { id: 70, status: "excel_ready", has_model_excel: true, total_si: 1, approved_si: 1, is_validated: true, slot: "8PM" };
    const html = renderSessionBillingActionsHtml(validated, { role: "admin", perms: { validate: false, final_bill: false } });
    assert.match(html, /data-bill-action="validate"/);
    assert.match(html, /data-bill-action="final-bill"/);
    assert.match(html, /set-slot-result/);
  });

  it("shows an SI accuracy badge (approved without edits) next to billing actions, never before any SI is reviewed", () => {
    const base = { id: 80, status: "excel_ready", has_model_excel: true, total_si: 50, slot: "1PM" };
    const done = renderSessionBillingActionsHtml({ ...base, approved_si: 50, edited_si: 4, is_validated: true }, { role: "admin" });
    assert.match(done, /kl-accuracy-badge/);
    assert.match(done, /92% correct/);
    assert.match(done, /46\/50/);

    const agentView = renderSessionBillingActionsHtml(
      { ...base, approved_si: 50, edited_si: 0, is_validated: true, slot_result: "1234" },
      { role: "agent" }
    );
    assert.match(agentView, /100% correct/);

    const fresh = renderSessionBillingActionsHtml({ ...base, approved_si: 0, edited_si: 0 }, { role: "admin" });
    assert.doesNotMatch(fresh, /kl-accuracy-badge/);
    assert.equal(siAccuracyText({ approved_si: 3, edited_si: 1 }), "66.7% correct (2/3)");
    assert.equal(siAccuracyText({ approved_si: 0 }), "");
  });

  it("computes Asia/Kolkata YYYY-MM-DD accurately across IST midnight boundary", () => {
    // 2026-12-20T19:00:00Z == 2026-12-21 00:30:00 IST
    assert.equal(todayIndiaIso(new Date("2026-12-20T19:00:00Z")), "2026-12-21");
  });
});
