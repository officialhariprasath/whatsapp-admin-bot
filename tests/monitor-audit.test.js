const { test } = require("node:test");
const assert = require("node:assert/strict");
const { nextCutoff, classify, parseCutoffs, sameSender } = require("../monitor-audit");
const { createAuditWriter, createMonitorBridge } = require("../monitor-bridge");
const ui = require("../public/monitor-activity");
const express = require("express");

const ist = (s) => Date.parse(`${s}+05:30`);

test("each message belongs to the next cutoff", () => {
  const c = ["13:00", "15:00"];
  assert.equal(nextCutoff(ist("2026-12-20T00:10:00"), c), ist("2026-12-20T13:00:00"));
  assert.equal(nextCutoff(ist("2026-12-20T12:59:59"), c), ist("2026-12-20T13:00:00"));
  assert.equal(nextCutoff(ist("2026-12-20T13:00:00"), c), ist("2026-12-20T15:00:00"));
  assert.equal(nextCutoff(ist("2026-12-31T23:59:00"), c), ist("2027-01-01T13:00:00"));
  assert.equal(nextCutoff(ist("2026-12-20T23:00:00"), ["00:00"]), ist("2026-12-21T00:00:00"));
  assert.equal(nextCutoff(ist("2026-12-20T23:00:00"), []), null);
  assert.equal(nextCutoff(null, c), null);
});

test("cutoff input is validated", () => {
  assert.deepEqual(parseCutoffs(["15:00", "09:05", "15:00"]), ["09:05", "15:00"]);
  for (const bad of [null, "15:00", ["24:00"], ["9:00"], ["12:60"], [5], Array(25).fill("10:00")]) assert.throws(() => parseCutoffs(bad));
});

test("timing classification", () => {
  const sentAt = ist("2026-12-20T14:50:00");
  const cutoffAt = ist("2026-12-20T15:00:00");
  const j = (at, receivedAt = at, extra = {}) => classify({ at, receivedAt, cutoffAt, sentAt, ...extra });
  assert.equal(j(cutoffAt - 1000), "before");
  assert.equal(j(cutoffAt), "after");
  assert.equal(j(cutoffAt - 1000, cutoffAt), "late");
  assert.equal(j(null, cutoffAt), "unknown");
  assert.equal(j(cutoffAt + 3600000, cutoffAt), "unknown");
  assert.equal(j(sentAt - 3600000, cutoffAt), "unknown");
  assert.equal(j(cutoffAt, cutoffAt, { cutoffAt: null }), "none");
  assert.equal(j(cutoffAt, cutoffAt, { cutoffAt: null, sentAt: null }), "unknown");
});

test("sender matching across WhatsApp id forms", () => {
  assert.equal(sameSender(["1@lid", "9@s.whatsapp.net"], ["9@s.whatsapp.net"]), true);
  assert.equal(sameSender(["1@lid"], ["2@lid"]), false);
  assert.equal(sameSender(["1@lid"], ["9@s.whatsapp.net"]), null);
  assert.equal(sameSender(["unknown"], ["1@lid"]), null);
});

test("writer retries outages in order and skips only bad events", async (t) => {
  t.mock.method(console, "error", () => {});
  const saved = [];
  let down = 2;
  const w = createAuditWriter(
    {
      ingest: async (events) => {
        if (down-- > 0) throw new Error("db down");
        if (events.includes("bad")) throw Object.assign(new Error("bad"), { code: "22P02" });
        saved.push(...events);
      },
      link: async (s) => saved.push(s),
      lookup: async () => saved.length,
    },
    { retryMs: 1 }
  );
  w.handle({ type: "events", events: ["a", "bad"] });
  w.handle({ type: "events", events: ["b"] });
  w.handle({ type: "link", state: "up" });
  const found = await new Promise((r) => w.handle({ type: "lookup", id: 1 }, r));
  assert.deepEqual(saved, ["a", "b", "up"]);
  assert.equal(found.parent, 3);
});

test("history is unavailable without storage and hides internal errors", async (t) => {
  t.mock.method(console, "error", () => {});
  const get = async (opts) => {
    const app = express();
    createMonitorBridge({ env: { MONITOR_AUTOSTART: "0" }, ...opts }).mount(app, (q, _s, n) => ((q.user = { orgId: 1 }), n()));
    const s = app.listen(0);
    await new Promise((r) => s.once("listening", r));
    const res = await fetch(`http://127.0.0.1:${s.address().port}/api/monitor/overview`, { headers: { "x-auth-token": "a" } });
    s.closeAllConnections();
    s.close();
    return [res.status, (await res.json()).error];
  };
  assert.equal((await get({}))[0], 503);
  const [status, msg] = await get({ audit: { overview: async () => { throw new Error("secret detail"); } } });
  assert.equal(status, 500);
  assert.doesNotMatch(msg, /secret/);
});

test("activity page helpers", () => {
  assert.equal(ui.fmtCutoff("00:05"), "12:05 AM");
  assert.equal(ui.fmtCutoff("12:00"), "12:00 PM");
  assert.equal(ui.fmtCutoff("15:30"), "3:30 PM");
  assert.equal(ui.today(Date.parse("2026-12-20T19:00:00Z")), "2026-12-21");
  assert.equal(ui.person({ name: "A", phone: "+91" }), "A · +91");
  assert.equal(ui.person({}), "Unknown sender");
  assert.equal(ui.body("image", "cap"), "[Photo] cap");
  assert.equal(ui.body("text", ""), "(empty message)");
  assert.equal(ui.duration(0, 125000), "2m 5s");
  assert.equal(ui.query({ group: "g", sender: " ", after: true }, "1.2"), "group=g&after=1&before=1.2");
  assert.deepEqual(ui.addCutoff(["15:00"], "13:00").list, ["13:00", "15:00"]);
  assert.ok(ui.addCutoff(["15:00"], "15:00").error);
  assert.ok(ui.addCutoff([], "").error);
  const merged = ui.mergeGroups([{ id: "a", name: "New" }, { id: "c" }], [{ id: "a", name: "Old", cutoffs: ["10:00"], active: true }, { id: "b", active: true, cutoffs: [] }], true);
  assert.deepEqual(merged.map((g) => [g.id, g.active, g.saved, g.cutoffs.length]), [["a", true, true, 1], ["c", true, false, 0], ["b", false, true, 0]]);
});
