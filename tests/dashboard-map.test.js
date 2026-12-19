const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  pickPrimarySession,
  buildDashboardGroupRow,
  flattenMasterReportRows,
  buildSlotProgress,
  buildSlotGrid,
  slotHour,
} = require("../dashboard-map");

describe("buildSlotGrid", () => {
  const groups = [
    { code: "B", times: ["1PM", "3PM"] },
    { code: "A", times: ["1PM", "8PM"] },
  ];
  const sessions = [
    { id: 1, group_code: "A", slot: "1PM", status: "excel_ready", message_count: 40 },
    { id: 2, group_code: "B", slot: "1PM", status: "receiving", message_count: 12 },
    { id: 3, group_code: "B", slot: "1PM", status: "ended", message_count: 5 },
  ];

  it("returns slots in clock order and one row per group sorted by code", () => {
    const g = buildSlotGrid(groups, sessions, { nowHour: 14 });
    assert.deepEqual(g.slots.map((s) => s.slot), ["1PM", "3PM", "8PM"]);
    assert.deepEqual(g.rows.map((r) => r.code), ["A", "B"]);
  });

  it("marks each cell done, live, overdue, upcoming or not scheduled", () => {
    const g = buildSlotGrid(groups, sessions, { nowHour: 14 });
    const a = g.rows[0].cells;
    const b = g.rows[1].cells;
    assert.equal(a["1PM"].state, "done");
    assert.equal(a["1PM"].messages, 40);
    assert.equal(a["3PM"].state, "na");
    assert.equal(a["8PM"].state, "upcoming");
    assert.equal(b["1PM"].state, "live");
    assert.equal(b["1PM"].messages, 12);
    assert.equal(b["3PM"].state, "upcoming");
    assert.equal(b["8PM"].state, "na");
    const later = buildSlotGrid(groups, sessions, { nowHour: 16 });
    assert.equal(later.rows[1].cells["3PM"].state, "overdue");
    assert.equal(later.rows[0].cells["8PM"].state, "upcoming");
  });

  it("totals messages per group, per slot and overall", () => {
    const g = buildSlotGrid(groups, sessions, { nowHour: 14 });
    assert.equal(g.rows[0].total, 40);
    assert.equal(g.rows[1].total, 12);
    assert.equal(g.slots[0].messages, 52);
    assert.equal(g.slots[0].scheduled, 2);
    assert.equal(g.slots[0].done, 1);
    assert.equal(g.slots[0].live, 1);
    assert.equal(g.slots[1].messages, 0);
    assert.equal(g.totalMessages, 52);
  });

  it("treats every unfinished slot as overdue for past dates and upcoming for future dates", () => {
    const past = buildSlotGrid(groups, [], { nowHour: 24 });
    assert.equal(past.rows[0].cells["8PM"].state, "overdue");
    const future = buildSlotGrid(groups, [], { nowHour: -1 });
    assert.equal(future.rows[0].cells["1PM"].state, "upcoming");
  });

  it("puts slots without a clock time last and never marks them overdue", () => {
    const g = buildSlotGrid([{ code: "X", times: ["8PM", "1"] }], [], { nowHour: 23 });
    assert.deepEqual(g.slots.map((s) => s.slot), ["8PM", "1"]);
    assert.equal(g.rows[0].cells["1"].state, "upcoming");
  });

  it("is empty when there are no groups", () => {
    const g = buildSlotGrid([], [], { nowHour: 12 });
    assert.deepEqual(g.slots, []);
    assert.deepEqual(g.rows, []);
    assert.equal(g.totalMessages, 0);
  });
});

describe("slotHour", () => {
  it("parses 12-hour slot labels into 24-hour clock hours", () => {
    assert.equal(slotHour("1PM"), 13);
    assert.equal(slotHour("8PM"), 20);
    assert.equal(slotHour("11AM"), 11);
    assert.equal(slotHour("12PM"), 12);
    assert.equal(slotHour("12AM"), 0);
    assert.equal(slotHour("bogus"), null);
  });
});

describe("buildSlotProgress", () => {
  const groups = [
    { code: "A", times: ["1PM", "3PM"] },
    { code: "B", times: ["1PM"] },
    { code: "C", times: ["1PM", "8PM"] },
  ];
  const sessions = [
    { id: 1, group_code: "A", slot: "1PM", status: "excel_ready", message_count: 40 },
    { id: 2, group_code: "B", slot: "1PM", status: "receiving", message_count: 12 },
    { id: 3, group_code: "A", slot: "3PM", status: "started", message_count: 0 },
  ];

  it("counts scheduled, live, done and pending groups per slot in clock order", () => {
    const out = buildSlotProgress(groups, sessions, { nowHour: 14 });
    assert.deepEqual(
      out.map((s) => s.slot),
      ["1PM", "3PM", "8PM"]
    );
    const one = out[0];
    assert.equal(one.scheduled, 3);
    assert.equal(one.done, 1);
    assert.equal(one.live, 1);
    assert.equal(one.pending, 1);
    assert.deepEqual(one.pendingCodes, ["C"]);
    assert.deepEqual(one.liveCodes, ["B"]);
    assert.equal(one.messages, 52);
  });

  it("flags pending groups as overdue only once the slot hour has passed", () => {
    const out = buildSlotProgress(groups, sessions, { nowHour: 14 });
    assert.equal(out[0].overdue, true);
    assert.equal(out[1].overdue, false);
    assert.equal(out[2].overdue, false);
    const late = buildSlotProgress(groups, sessions, { nowHour: 21 });
    assert.equal(late.find((s) => s.slot === "8PM").overdue, true);
    assert.deepEqual(late.find((s) => s.slot === "8PM").pendingCodes, ["C"]);
  });

  it("gives a 15 minute grace period before a slot counts as overdue", () => {
    const early = buildSlotProgress(groups, sessions, { nowHour: 13, nowMinute: 5 });
    assert.equal(early[0].overdue, false);
    const late = buildSlotProgress(groups, sessions, { nowHour: 13, nowMinute: 15 });
    assert.equal(late[0].overdue, true);
  });

  it("counts only ended or excel_ready sessions as done", () => {
    const out = buildSlotProgress(
      [{ code: "Q", times: ["1PM"] }],
      [{ id: 5, group_code: "Q", slot: "1PM", status: "idle", message_count: 0 }],
      { nowHour: 12 }
    );
    assert.equal(out[0].done, 0);
    assert.equal(out[0].pending, 1);
  });

  it("ignores sessions for slots a group is not scheduled for", () => {
    const out = buildSlotProgress(
      [{ code: "X", times: ["6PM"] }],
      [{ id: 9, group_code: "X", slot: "1PM", status: "excel_ready", message_count: 3 }],
      { nowHour: 10 }
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].slot, "6PM");
    assert.equal(out[0].pending, 1);
    assert.equal(out[0].done, 0);
  });

  it("returns an empty list when there are no groups", () => {
    assert.deepEqual(buildSlotProgress([], [], { nowHour: 12 }), []);
  });
});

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
