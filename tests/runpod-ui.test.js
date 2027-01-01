const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { renderSessionBillingActionsHtml } = require("../public/validation-modal");
const { buildDashboardGroupRow } = require("../dashboard-map");

describe("runpod UI status", () => {
  it("shows AI processing while keeping Upload Model Excel", () => {
    const html = renderSessionBillingActionsHtml(
      { id: 91, status: "excel_ready", has_excel: true, has_model_excel: false, ai_status: "running" },
      { role: "admin" }
    );
    assert.match(html, /AI processing/i);
    assert.match(html, /Upload Model Excel/);
    assert.doesNotMatch(html, /data-bill-action="validate"/);
  });

  it("shows AI failed and a retry action while keeping manual upload", () => {
    const html = renderSessionBillingActionsHtml(
      { id: 92, status: "excel_ready", has_excel: true, has_model_excel: false, ai_status: "failed", ai_error: "GPU unavailable" },
      { role: "admin" }
    );
    assert.match(html, /AI failed/i);
    assert.match(html, /data-bill-action="ai-retry"/);
    assert.match(html, /Upload Model Excel/);
  });

  it("shows Ready for validation after the model Excel is ingested", () => {
    const html = renderSessionBillingActionsHtml(
      { id: 93, status: "excel_ready", has_model_excel: true, total_si: 2, approved_si: 0, ai_status: "done" },
      { role: "admin" }
    );
    assert.match(html, /Validate/);
    assert.match(html, /Re-upload/);
    assert.doesNotMatch(html, /AI processing/i);
  });

  it("retries AI through the shared billing fetch even when apiFetch is not passed", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "public", "validation-modal.js"), "utf8");
    assert.match(src, /action === "ai-retry"/);
    assert.match(src, /safeBillingFetch\(apiFetch\)/);
    assert.doesNotMatch(src, /if \(typeof apiFetch !== "function"\) return;/);
  });

  it("maps AI fields onto dashboard rows so the badge can render", () => {
    const row = buildDashboardGroupRow(
      { code: "G1", times: ["8PM"] },
      [{
        id: 7,
        status: "excel_ready",
        slot: "8PM",
        created_at: "2026-12-30T12:00:00Z",
        excel_path: "exports/a.xlsm",
        ai_status: "queued",
        ai_error: null,
      }]
    );
    assert.equal(row.ai_status, "queued");
    assert.equal(row.has_model_excel, false);
  });
});
