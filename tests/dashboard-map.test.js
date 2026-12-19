const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  pickPrimarySession,
  buildDashboardGroupRow,
  flattenMasterReportRows,
} = require("../dashboard-map");

describe("pickPrimarySession", () => {
  it("prefers a running session over excel_ready", () => {
    const primary = pickPrimarySession([
      { id: 1, status: "excel_ready", slot: "1PM", created_at: "2026-12-18T08:00:00Z" },
      { id: 2, status: "receiving", slot: "3PM", created_at: "2026-12-18T09:00:00Z" },
    ]);
    assert.equal(primary.id, 2);
    assert.equal(primary.slot, "3PM");
  });

  it("falls back to newest when none are running", () => {
    const primary = pickPrimarySession([
      { id: 1, status: "excel_ready", slot: "1PM", created_at: "2026-12-18T08:00:00Z" },
      { id: 2, status: "excel_ready", slot: "3PM", created_at: "2026-12-18T10:00:00Z" },
    ]);
    assert.equal(primary.id, 2);
  });

  it("returns null for empty list", () => {
    assert.equal(pickPrimarySession([]), null);
    assert.equal(pickPrimarySession(null), null);
  });
});

describe("buildDashboardGroupRow", () => {
  it("exposes other_sessions when a group has multiple slots today", () => {
    const row = buildDashboardGroupRow(
      { code: "BA1406", times: ["1PM", "3PM"], agent_ids: [1] },
      [
        { id: 10, status: "excel_ready", slot: "1PM", message_count: 5, created_at: "2026-12-18T08:00:00Z" },
        { id: 11, status: "started", slot: "3PM", message_count: 2, created_at: "2026-12-18T09:00:00Z" },
      ]
    );
    assert.equal(row.group_code, "BA1406");
    assert.equal(row.session_id, 11);
    assert.equal(row.slot, "3PM");
    assert.equal(row.status, "started");
    assert.equal(row.other_sessions.length, 1);
    assert.equal(row.other_sessions[0].session_id, 10);
    assert.equal(row.other_sessions[0].slot, "1PM");
  });

  it("returns idle when the group has no sessions", () => {
    const row = buildDashboardGroupRow({ code: "ZZ1", times: ["1PM"] }, []);
    assert.equal(row.status, "idle");
    assert.equal(row.session_id, null);
    assert.deepEqual(row.other_sessions, []);
  });
});

describe("flattenMasterReportRows", () => {
  it("emits one row per session instead of one per group", () => {
    const rows = flattenMasterReportRows(
      [
        { code: "A", times: ["1PM", "3PM"] },
        { code: "B", times: ["6PM"] },
      ],
      {
        A: [
          { id: 1, slot: "1PM", status: "excel_ready" },
          { id: 2, slot: "3PM", status: "started" },
        ],
      }
    );
    assert.equal(rows.length, 3);
    assert.equal(rows[0].group_code, "A");
    assert.equal(rows[0].session.id, 1);
    assert.equal(rows[1].session.id, 2);
    assert.equal(rows[2].group_code, "B");
    assert.equal(rows[2].session, null);
  });
});
