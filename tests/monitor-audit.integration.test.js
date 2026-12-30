// End-to-end: scripted WhatsApp events -> monitor process -> IPC -> Postgres -> API.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const db = require("../db");
const { createMonitorAudit } = require("../monitor-audit");
const { isolatedPool, fakeMonitorDir, startStack, until } = require("./helpers/monitor-env");

const G1 = "120363000000000001@g.us";
const G2 = "120363000000000002@g.us";
const ist = (hm, day = "2026-12-20") => Date.parse(`${day}T${hm.length === 5 ? `${hm}:00` : hm}+05:30`);
const iso = (hm, day) => new Date(ist(hm, day)).toISOString();

let env, dir, stack;
const port = 3400 + (process.pid % 200) * 2;
const now = () => ist("18:00");

before(async () => {
  env = await isolatedPool();
  dir = fakeMonitorDir();
  stack = await startStack({ pool: env.pool, port, dir, now });
  await env.pool.query("INSERT INTO message_monitor_auth (type, id, value) VALUES ('__creds', 'creds', 'x')");
});
after(async () => {
  await stack?.stop();
  await env?.drop();
  await db.pool.end();
  fs.rmSync(dir, { recursive: true, force: true });
});

const feed = (messages, extra = {}) => stack.drive({ messages, now: extra.now ?? messages.at(-1).at + 1000, ...extra });
const find = (pred, q = "") => until(async () => (await stack.api(`/activity?limit=100${q}`)).items.find(pred), "activity");
const cutoffs = (g, list) => stack.api(`/groups/${encodeURIComponent(g)}/cutoffs`, { method: "PUT", body: { cutoffs: list } });

test("history routes are restricted", async () => {
  for (const r of ["/overview", "/activity", "/activity/1"]) {
    assert.equal((await stack.api(r, { headers: { "x-auth-token": "" } })).status, 401);
    assert.equal((await stack.api(r, { headers: { "x-org": "2" } })).status, 403);
  }
  assert.equal((await stack.api(`/groups/${G1}/cutoffs`, { method: "PUT", body: { cutoffs: [] }, headers: { "x-org": "2" } })).status, 403);
});

test("first cutoffs also cover recent messages", async () => {
  await feed([{ kind: "text", id: "early", at: ist("14:40"), text: "early" }]);
  await feed([{ kind: "edit", id: "early-e", target: "early", at: ist("15:01"), text: "early 2" }]);
  assert.equal((await find((i) => i.text === "early 2")).timing, "none");
  const r = await cutoffs(G1, ["15:00", "13:00", "15:00"]);
  assert.deepEqual([r.cutoffs, r.applied], [["13:00", "15:00"], 1]);
  assert.equal((await find((i) => i.text === "early 2")).timing, "after");
  assert.equal((await cutoffs(G1, ["25:00"])).status, 400);
  assert.equal((await cutoffs("nope@g.us", ["10:00"])).status, 404);
  await cutoffs(G2, ["16:00"]);
});

test("edits and deletions are judged against the cutoff and the original is kept", async () => {
  await feed([{ kind: "text", id: "m1", at: ist("14:50"), text: "546 20 set", secret: true }]);
  await feed([{ kind: "secretEdit", id: "m1-e1", target: "m1", at: ist("14:55"), text: "555 20 set" }]);
  await feed([{ kind: "edit", id: "m1-e2", target: "m1", at: ist("15:02"), text: "666 20 set" }]);
  await feed([{ kind: "delete", id: "m1-d", target: "m1", at: ist("15:05") }]);
  const del = await find((i) => i.type === "delete");
  const h = await stack.api(`/activity/${del.id}`);
  assert.equal(h.groupName, "Alpha group");
  assert.equal(h.original.text, "546 20 set");
  assert.equal(h.original.cutoffAt, iso("15:00"));
  assert.deepEqual(h.original.sender, { name: "Alice", phone: "+919111111111", me: false });
  assert.deepEqual(h.events.map((e) => [e.type, e.previous, e.text, e.timing]), [
    ["message", null, "546 20 set", null],
    ["edit", "546 20 set", "555 20 set", "before"],
    ["edit", "555 20 set", "666 20 set", "after"],
    ["delete", "666 20 set", null, "after"],
  ]);
  assert.equal(h.events[2].receivedAt, iso("15:02:01"));
  const orig = await find((i) => i.text === "546 20 set");
  assert.deepEqual([orig.edited, orig.deleted], [true, true]);
});

test("deletion before cutoff, late delivery and unknown time", async () => {
  await feed([
    { kind: "text", id: "m2", from: "BOB", at: ist("14:30"), text: "bob one" },
    { kind: "text", id: "m3", from: "BOB", at: ist("14:31"), text: "bob two" },
    { kind: "text", id: "m4", from: "BOB", at: ist("14:32"), text: "bob three" },
  ]);
  await feed([{ kind: "delete", id: "m2-d", target: "m2", from: "BOB", at: ist("14:59:59") }], { now: ist("14:59:59") });
  await feed([{ kind: "edit", id: "m3-e", target: "m3", from: "BOB", at: ist("14:58"), text: "late edit" }], { now: ist("15:10"), offline: true });
  await feed([{ kind: "edit", id: "m4-e", target: "m4", from: "BOB", text: "no time" }], { now: ist("15:11") });
  assert.equal((await find((i) => i.previous === "bob one")).timing, "before");
  const late = await find((i) => i.text === "late edit");
  assert.deepEqual([late.timing, late.offline], ["late", true]);
  assert.equal((await find((i) => i.text === "no time")).timing, "unknown");
});

test("duplicates, other groups and forged changes", async () => {
  const before = (await stack.api("/activity")).counts;
  await feed([
    { kind: "text", id: "m1", at: ist("14:50"), text: "OVERWRITE" },
    { kind: "edit", id: "m1-e2", target: "m1", at: ist("15:02"), text: "666 20 set" },
    { kind: "delete", id: "m1-d2", target: "m1", at: ist("15:06") },
    { kind: "edit", id: "forged", target: "m3", at: ist("15:06"), text: "forged" },
  ]);
  await feed([{ kind: "delete", id: "x-d", group: G2, target: "m3", at: ist("15:07") }]);
  const cross = await find((i) => i.groupId === G2);
  assert.deepEqual([cross.linked, cross.previous, cross.timing], [false, null, "unknown"]);
  const h = await stack.api(`/activity/${cross.id}`);
  assert.equal(h.original, null);
  const after = (await stack.api("/activity")).counts;
  assert.deepEqual(after, { ...before, deletes: before.deletes + 1 });
  assert.equal((await find((i) => i.text === "bob two")).deleted, false);
});

test("admin deletion and media", async () => {
  await feed([{ kind: "image", id: "img", group: G2, at: ist("15:20"), text: "photo caption" }]);
  await feed([{ kind: "delete", id: "img-d", group: G2, from: "ADMIN", author: "ALICE", target: "img", at: ist("15:21") }]);
  const d = await find((i) => i.previous === "photo caption");
  assert.deepEqual([d.byAdmin, d.kind, d.sender.name, d.author.name, d.timing], [true, "image", "Owner", "Alice", "before"]);
  assert.ok(await find((i) => i.id === d.id, "&sender=alice"));
});

test("out-of-order and unreadable delivery", async () => {
  await feed([{ kind: "edit", id: "o-e", target: "o1", at: ist("15:30"), text: "orphan edit" }]);
  assert.equal((await find((i) => i.text === "orphan edit")).linked, false);
  await feed([{ kind: "stub", id: "o1", at: ist("12:50") }], { now: ist("15:31") });
  await find((i) => i.type === "unreadable");
  await feed([{ kind: "text", id: "o1", at: ist("12:50"), text: "recovered" }], { now: ist("15:32") });
  const e = await find((i) => i.text === "orphan edit" && i.linked);
  assert.deepEqual([e.previous, e.timing, e.cutoffAt], ["recovered", "after", iso("13:00")]);
  assert.equal((await stack.api("/activity?type=unreadable")).items.length, 0);
});

test("filters and paging", async () => {
  const all = await stack.api("/activity?limit=100");
  const flagged = await stack.api("/activity?after=1");
  assert.ok(flagged.items.length > 0 && flagged.items.every((i) => i.timing === "after"));
  assert.equal(flagged.items.length, all.counts.after);
  assert.ok((await stack.api("/activity?type=changes")).items.every((i) => ["edit", "delete"].includes(i.type)));
  assert.ok((await stack.api(`/activity?group=${encodeURIComponent(G2)}`)).items.every((i) => i.groupId === G2));
  assert.ok((await stack.api("/activity?sender=92222")).items.every((i) => i.sender.name === "Bob"));
  assert.equal((await stack.api("/activity?sender=%25")).items.length, 0);
  assert.equal((await stack.api("/activity?date=2026-12-20")).counts.messages, all.counts.messages);
  assert.equal((await stack.api("/activity?date=2026-12-21")).items.length, 0);
  for (const q of ["date=2026-02-31", "date=x", "type=x", "before=x"]) assert.equal((await stack.api(`/activity?${q}`)).status, 400);
  assert.equal((await stack.api("/activity/abc")).status, 404);
  assert.equal((await stack.api("/activity/999999")).status, 404);
  const seen = [];
  let cursor = "";
  do {
    const p = await stack.api(`/activity?limit=3${cursor ? `&before=${cursor}` : ""}`);
    seen.push(...p.items.map((i) => i.id));
    cursor = p.next;
  } while (cursor);
  assert.deepEqual(seen, all.items.map((i) => i.id));
});

test("changing cutoffs keeps earlier ones; evidence cannot be altered", async () => {
  assert.equal((await cutoffs(G1, ["20:00"])).applied, 0);
  assert.equal((await find((i) => i.text === "546 20 set")).cutoffAt, iso("15:00"));
  await assert.rejects(env.pool.query("UPDATE message_monitor_events SET content = 'x'"), /cannot be changed/);
  await assert.rejects(env.pool.query("DELETE FROM message_monitor_events"), /cannot be deleted/);
  await assert.rejects(env.pool.query("TRUNCATE message_monitor_events"), /cannot be deleted/);
});

test("disconnections, crashes and restarts are recorded", async () => {
  const gaps = async () => (await stack.api("/overview")).gaps;
  await stack.drive({ close: 428 });
  assert.deepEqual((await until(async () => (await gaps())[0], "gap")).endedAt, null);
  await stack.drive({ open: true });
  const g = await until(async () => (await gaps()).find((x) => x.endedAt), "gap end");
  assert.equal(g.reason, "lost");

  const { pid } = await stack.drive({});
  await stack.drive({ crash: true }).catch(() => {});
  await until(async () => (await stack.drive({})).pid !== pid, "restart");
  await until(async () => (await gaps()).filter((x) => x.reason === "restart" && x.endedAt).length === 1, "crash gap");

  await stack.stop();
  stack = await startStack({ pool: env.pool, port, dir, now });
  await until(async () => (await gaps()).filter((x) => x.reason === "restart" && x.endedAt).length === 2, "restart gap");
  assert.ok(await find((i) => i.text === "546 20 set"));

  await stack.drive({ close: 401 });
  await until(async () => (await gaps()).find((x) => x.reason === "logged_out" && !x.endedAt), "logout gap");
  assert.ok((await stack.api("/overview")).groups.length >= 2);
});

test("a hard stop leaves a gap from the last heartbeat", async () => {
  const a = createMonitorAudit(env.pool);
  const t = Date.now() + 1000;
  await a.link("up", undefined, t);
  await a.link("beat", undefined, t + 30000);
  await a.link("boot", undefined, t + 90000);
  await a.link("boot", undefined, t + 95000);
  const open = (await a.overview()).gaps.filter((g) => !g.endedAt);
  assert.equal(open.length, 1);
  assert.equal(open[0].startedAt, new Date(t + 30000).toISOString());
});

test("a retired server takes over again when the newer one is gone", async () => {
  const { createMonitorStore } = require("../monitor-store");
  const a = createMonitorStore(env.pool);
  const b = createMonitorStore(env.pool);
  assert.equal(await a.isOwner(), true);
  assert.equal(await b.isOwner(), true);
  assert.equal(await a.heartbeat(), false);
  assert.equal(await a.reclaim(), false);
  await env.pool.query("UPDATE message_monitor_owner SET seen_at = NOW() - INTERVAL '5 minutes'");
  assert.equal(await a.reclaim(), true);
  assert.equal(await b.isOwner(), false);
});

test("odd text and high volume across 120 groups", async (t) => {
  const a = createMonitorAudit(env.pool);
  const base = { senderId: "1@lid", senderName: "Z", at: ist("10:00", "2026-12-22"), receivedAt: ist("10:00", "2026-12-22") };
  await a.ingest([{ ...base, type: "message", groupId: "odd@g.us", waId: "odd", kind: "text", text: "a\u0000b \ud83d മലയാളം <b>" }, null, { type: "x" }]);
  assert.match((await a.activity({ group: "odd@g.us" })).items[0].text, /^ab .* മലയാളം <b>$/);
  const events = [];
  for (let g = 0; g < 120; g += 1) {
    for (let i = 0; i < 40; i += 1) {
      const groupId = `load${g}@g.us`;
      events.push({ ...base, type: "message", groupId, waId: `m${i}`, kind: "text", text: `msg ${i}`, secret: "c2VjcmV0" });
      if (i % 10 === 0) events.push({ ...base, type: "delete", groupId, waId: `d${i}`, targetId: `m${i}` });
    }
  }
  const start = Date.now();
  for (let i = 0; i < events.length; i += 200) await a.ingest(events.slice(i, i + 200));
  const wrote = Date.now() - start;
  const q = Date.now();
  const r = await a.activity({ date: "2026-12-22" });
  t.diagnostic(`${events.length} events stored in ${wrote}ms, queried in ${Date.now() - q}ms`);
  assert.deepEqual([r.counts.messages, r.counts.deletes], [4801, 480]);
  assert.equal(await a.ingest(events.slice(0, 200)), 0);
});

test("named sessions are frozen on messages and their changes", async () => {
  const a = createMonitorAudit(env.pool);
  const g = "named@g.us";
  await a.syncGroups([{ id: g, name: "Named", members: 3 }]);
  const put = (sessions) => stack.api(`/groups/${encodeURIComponent(g)}/cutoffs`, { method: "PUT", body: { sessions } });
  assert.equal((await put([{ name: "Afternoon", cutoff: "15:00" }, { name: "Evening", cutoff: "18:00" }])).status, 200);
  assert.equal((await put([{ cutoff: "15:00" }, { cutoff: "15:00" }])).status, 400);
  const grp = (await a.overview()).groups.find((x) => x.id === g);
  assert.deepEqual(grp.sessions, [{ name: "Afternoon", cutoff: "15:00" }, { name: "Evening", cutoff: "18:00" }]);
  const ev = (o, hm) => ({ groupId: g, senderId: "1@lid", kind: "text", at: ist(hm), receivedAt: ist(hm), ...o });
  await a.ingest([
    ev({ type: "message", waId: "a", text: "a" }, "14:50"),
    ev({ type: "edit", waId: "a1", targetId: "a", text: "a1" }, "14:55"),
    ev({ type: "edit", waId: "a2", targetId: "a", text: "a2" }, "15:02"),
    ev({ type: "message", waId: "b", text: "b" }, "15:05"),
    ev({ type: "edit", waId: "b1", targetId: "b", text: "b1" }, "15:10"),
    ev({ type: "delete", waId: "b2", targetId: "b" }, "18:05"),
  ]);
  await put([{ name: "Renamed", cutoff: "15:00" }]);
  const items = (await a.activity({ group: g })).items.reverse();
  assert.deepEqual(items.map((i) => [i.text || "del", i.session, i.timing]), [
    ["a", "Afternoon", null], ["a1", "Afternoon", "before"], ["a2", "Afternoon", "after"],
    ["b", "Evening", null], ["b1", "Evening", "before"], ["del", "Evening", "after"],
  ]);
  await a.setCutoffs(g, ["15:00", "20:00"]);
  assert.deepEqual((await a.overview()).groups.find((x) => x.id === g).sessions, [{ name: "Renamed", cutoff: "15:00" }, { name: "", cutoff: "20:00" }]);
});
