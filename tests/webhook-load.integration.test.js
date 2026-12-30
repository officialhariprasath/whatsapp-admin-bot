const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const XLSX = require("xlsx");
const { io } = require("socket.io-client");
const db = require("../db");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const SA_USER = process.env.SUPERADMIN_USERNAME || "superadmin";
const SA_PASS = process.env.SUPERADMIN_PASSWORD || "superadmin123";
const ADMIN_FROM = "919000000001";
const UNKNOWN_FROM = "919000000222";

const stamp = Date.now().toString(36);
const GROUP = `LOAD${stamp}`.toUpperCase().slice(0, 14);
const AGENT_PHONE = "9000007" + String(Date.now()).slice(-3);
const AGENT_FROM = "91" + AGENT_PHONE;
const AGENT_USER = `load_agent_${stamp}`;
const AGENT_PASS = "load-agent-pass";
const MANAGER_USER = `load_mgr_${stamp}`;
const MANAGER_PHONE = "9000006" + String(Date.now()).slice(-3);
const ORG2_ADMIN = `load_org2_${stamp}`;
const ORG2_PASS = "load-org2-pass";

let waSeq = 0;
const waId = (label = "m") => `wamid.${stamp}.${label}.${++waSeq}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function json(path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, body: data };
}

function payload(...messages) {
  return { object: "whatsapp_business_account", entry: [{ changes: [{ value: { messages } }] }] };
}

function textMsg(from, body, { id = waId(), timestamp } = {}) {
  const m = { from, type: "text", text: { body } };
  if (id) m.id = id;
  if (timestamp != null) m.timestamp = String(timestamp);
  return m;
}

function pick(from, replyId, id = waId("pick")) {
  return { from, id, type: "interactive", interactive: { list_reply: { id: replyId } } };
}

async function postRaw(body) {
  const started = Date.now();
  const res = await fetch(BASE + "/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, ms: Date.now() - started };
}

const post = (...messages) => postRaw(payload(...messages));
const drain = () => fetch(BASE + "/api/test/webhook-drain", { method: "POST" });

async function send(...messages) {
  const r = await post(...messages);
  await drain();
  return r;
}

async function outbox() {
  return (await json("/api/test/whatsapp-outbox")).body;
}

const clearOutbox = () => json("/api/test/whatsapp-outbox/clear", { method: "POST" });

async function latestSession(slot) {
  const { rows } = await db.pool.query(
    "SELECT * FROM sessions WHERE group_code = $1 AND slot = $2 ORDER BY id DESC LIMIT 1",
    [GROUP, slot]
  );
  return rows[0] || null;
}

async function messageContents(sessionId) {
  return (await db.getMessages(sessionId)).map((m) => m.content);
}

async function startSlot(from, slot) {
  await send(pick(from, `GROUP_${GROUP}`), pick(from, `TIME_${slot}`));
  const s = await latestSession(slot);
  assert.ok(s && ["started", "receiving"].includes(s.status), `slot ${slot} should be active`);
  return s;
}

async function endFor(from) {
  await send(textMsg(from, "/end"));
}

const completed = (slot, count) =>
  `✅ Session completed\n\nGroup: ${GROUP}\nTime slot: ${slot}\nMessages received: ${count}\n\n🎉 All done!\n🧾 Your results will be shared soon.`;

function excelColumnB(filePath) {
  const wb = XLSX.readFile(filePath);
  const ws = wb.Sheets.Raw_Output;
  const out = [];
  for (let r = 2; r < 500; r += 1) {
    const cell = ws[`B${r}`];
    if (!cell || cell.v == null || cell.v === "") break;
    out.push(String(cell.v));
  }
  return out;
}

function connectSocket(token) {
  return new Promise((resolve, reject) => {
    const socket = io(BASE, {
      auth: { token },
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
    });
    const events = [];
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("socket timeout"));
    }, 5000);
    socket.on("dashboard-update", () => events.push(Date.now()));
    socket.on("joined", (d) => {
      clearTimeout(timer);
      resolve({ socket, events, orgId: d.orgId });
    });
    socket.on("connect_error", (err) => {
      clearTimeout(timer);
      socket.close();
      reject(err);
    });
  });
}

describe("WhatsApp webhook under load: fast reply, dedupe, ordering, export queue, live updates", () => {
  let adminToken;
  let agentId;
  let managerId;
  let saToken;
  let org2Id;
  const sockets = [];

  before(async () => {
    const ping = await json("/api/test/whatsapp-outbox");
    assert.equal(ping.status, 200, "Start the local server with WHATSAPP_STUB=1");
    await json("/api/test/processing-delay", { method: "POST", body: { ms: 0 } });
    await json("/api/test/export-failures", { method: "POST", body: { count: 0 } });

    const admin = await json("/api/login", {
      method: "POST",
      body: { role: "admin", identifier: "admin", password: "admin123" },
    });
    assert.equal(admin.status, 200);
    adminToken = admin.body.token;
    const auth = { "x-auth-token": adminToken };

    const agent = await json("/api/agents", {
      method: "POST",
      headers: auth,
      body: { phone: AGENT_PHONE, username: AGENT_USER, password: AGENT_PASS },
    });
    assert.equal(agent.status, 200, JSON.stringify(agent.body));
    agentId = agent.body.agent.id;

    const manager = await json("/api/managers", {
      method: "POST",
      headers: auth,
      body: { phone: MANAGER_PHONE, username: MANAGER_USER, password: "load-mgr-pass" },
    });
    assert.equal(manager.status, 200, JSON.stringify(manager.body));
    managerId = manager.body.manager.id;

    const group = await json("/api/groups", {
      method: "POST",
      headers: auth,
      body: {
        code: GROUP,
        times: ["1PM", "3PM", "6PM", "8PM", "9PM", "10PM"],
        agentIds: [agentId],
        managerIds: [managerId],
      },
    });
    assert.equal(group.status, 200, JSON.stringify(group.body));

    const sa = await json("/api/superadmin/login", {
      method: "POST",
      body: { username: SA_USER, password: SA_PASS },
    });
    assert.equal(sa.status, 200, JSON.stringify(sa.body));
    saToken = sa.body.token;
    const org2 = await json("/api/superadmin/orgs", {
      method: "POST",
      headers: { "x-superadmin-token": saToken },
      body: { name: `Load org ${stamp}`, adminUsername: ORG2_ADMIN, adminPassword: ORG2_PASS },
    });
    assert.equal(org2.status, 200, JSON.stringify(org2.body));
    org2Id = org2.body.org.id;
  });

  after(async () => {
    for (const s of sockets) s.close();
    await json("/api/test/processing-delay", { method: "POST", body: { ms: 0 } });
    await json("/api/test/export-failures", { method: "POST", body: { count: 0 } });
    await endFor(AGENT_FROM);
    await endFor(ADMIN_FROM);
    const { rows } = await db.pool.query(
      "SELECT excel_path FROM sessions WHERE group_code = $1 AND excel_path IS NOT NULL",
      [GROUP]
    );
    for (const r of rows) {
      try {
        fs.unlinkSync(r.excel_path);
      } catch {}
    }
    const relog = await json("/api/login", {
      method: "POST",
      body: { role: "admin", identifier: "admin", password: "admin123" },
    });
    const auth = { "x-auth-token": relog.body?.token || adminToken };
    await json(`/api/groups/${GROUP}`, { method: "DELETE", headers: auth });
    if (agentId) await json(`/api/agents/${agentId}`, { method: "DELETE", headers: auth });
    if (managerId) await json(`/api/managers/${managerId}`, { method: "DELETE", headers: auth });
    if (org2Id) {
      await json(`/api/superadmin/orgs/${org2Id}`, {
        method: "DELETE",
        headers: { "x-superadmin-token": saToken },
      });
    }
    await db.pool.query("DELETE FROM webhook_inbox WHERE wa_message_id LIKE $1", [`wamid.${stamp}.%`]);
    await db.pool.end();
    await clearOutbox();
  });

  // ---------------- Change A: reply to Meta immediately ----------------

  it("replies 200 well before slow processing finishes, then stores the message", async () => {
    const s = await startSlot(AGENT_FROM, "1PM");
    await json("/api/test/processing-delay", { method: "POST", body: { ms: 3000 } });
    try {
      const r = await post(textMsg(AGENT_FROM, "FAST 1"));
      assert.equal(r.status, 200);
      assert.ok(r.ms < 500, `webhook took ${r.ms} ms`);
      assert.deepEqual(await messageContents(s.id), [], "not processed yet");
    } finally {
      await json("/api/test/processing-delay", { method: "POST", body: { ms: 0 } });
    }
    await drain();
    assert.deepEqual(await messageContents(s.id), ["FAST 1"]);
    await endFor(AGENT_FROM);
  });

  it("returns 200 and stores nothing for status-only, empty and malformed payloads", async () => {
    const before = (await db.pool.query("SELECT COUNT(*)::int AS n FROM webhook_inbox")).rows[0].n;
    for (const body of [
      { entry: [{ changes: [{ value: { statuses: [{ id: "wamid.status", status: "read" }] } }] }] },
      {},
      { entry: "garbage" },
      { entry: [{ changes: [{ value: { messages: [{ type: "text" }] } }] }] },
    ]) {
      const r = await postRaw(body);
      assert.equal(r.status, 200);
    }
    await drain();
    const afterN = (await db.pool.query("SELECT COUNT(*)::int AS n FROM webhook_inbox")).rows[0].n;
    assert.equal(afterN, before);
  });

  it("processes every message of a batched delivery, in order", async () => {
    const s = await startSlot(AGENT_FROM, "3PM");
    await send(
      textMsg(AGENT_FROM, "BATCH 1"),
      textMsg(AGENT_FROM, "BATCH 2"),
      textMsg(AGENT_FROM, "BATCH 3")
    );
    assert.deepEqual(await messageContents(s.id), ["BATCH 1", "BATCH 2", "BATCH 3"]);
    await endFor(AGENT_FROM);
  });

  // ---------------- Change B: duplicates and send time ----------------

  it("stores a re-delivered WhatsApp message once (sequential and parallel)", async () => {
    const s = await startSlot(AGENT_FROM, "6PM");
    const dupA = textMsg(AGENT_FROM, "DUP A", { id: waId("dupA") });
    await send(dupA);
    await send(dupA);
    const dupB = textMsg(AGENT_FROM, "DUP B", { id: waId("dupB") });
    const results = await Promise.all([post(dupB), post(dupB), post(dupB)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
    await drain();
    assert.deepEqual(await messageContents(s.id), ["DUP A", "DUP B"]);
    const row = await latestSession("6PM");
    assert.equal(row.message_count, 2);
    const { rows } = await db.pool.query(
      "SELECT COUNT(*)::int AS n FROM webhook_inbox WHERE wa_message_id IN ($1, $2)",
      [dupA.id, dupB.id]
    );
    assert.equal(rows[0].n, 2);
    await endFor(AGENT_FROM);
  });

  it("keeps same text with different ids, and messages without an id", async () => {
    const s = await startSlot(AGENT_FROM, "8PM");
    await send(textMsg(AGENT_FROM, "SAME"), textMsg(AGENT_FROM, "SAME"));
    await send(textMsg(AGENT_FROM, "NOID", { id: null }));
    await send(textMsg(AGENT_FROM, "NOID", { id: null }));
    assert.deepEqual(await messageContents(s.id), ["SAME", "SAME", "NOID", "NOID"]);
    assert.equal((await latestSession("8PM")).message_count, 4);
    await endFor(AGENT_FROM);
  });

  it("orders messages and Excel rows by WhatsApp send time, ties by arrival", async () => {
    const s = await startSlot(AGENT_FROM, "9PM");
    const t = Math.floor(Date.now() / 1000) - 120;
    await send(textMsg(AGENT_FROM, "THIRD", { timestamp: t + 30 }));
    await send(textMsg(AGENT_FROM, "FIRST", { timestamp: t }));
    await send(textMsg(AGENT_FROM, "SECOND-A", { timestamp: t + 10 }));
    await send(textMsg(AGENT_FROM, "SECOND-B", { timestamp: t + 10 }));
    await send(textMsg(AGENT_FROM, "BAD-TS", { timestamp: "not-a-number" }));
    const expected = ["FIRST", "SECOND-A", "SECOND-B", "THIRD", "BAD-TS"];
    assert.deepEqual(await messageContents(s.id), expected);

    const stored = (await db.getMessages(s.id)).find((m) => m.content === "FIRST");
    assert.equal(new Date(stored.sent_at).getTime(), t * 1000);

    await clearOutbox();
    await endFor(AGENT_FROM);
    const ended = await latestSession("9PM");
    assert.equal(ended.status, "excel_ready");
    assert.deepEqual(excelColumnB(ended.excel_path), expected);
  });

  // ---------------- /end and the Excel queue ----------------

  it("/end replies once with the summary, exports in the background without sending the file and frees the slot", async () => {
    const s = await startSlot(AGENT_FROM, "10PM");
    await send(textMsg(AGENT_FROM, "E1"));
    await clearOutbox();
    const endMsg = textMsg(AGENT_FROM, "/end", { id: waId("end") });
    await send(endMsg);
    await send(endMsg);

    const row = await latestSession("10PM");
    assert.equal(row.id, s.id);
    assert.equal(row.status, "excel_ready");
    assert.equal(row.export_state, "done");
    assert.ok(fs.existsSync(row.excel_path));

    assert.deepEqual(await outbox(), [{ to: AGENT_FROM, type: "text", body: completed("10PM", 1) }], "one summary, no file, duplicate /end ignored");
    const dl = await fetch(`${BASE}/api/download/${s.id}`, { headers: { "x-auth-token": adminToken } });
    assert.equal(dl.status, 200, "the Excel stays available on the dashboard");

    const again = await startSlot(AGENT_FROM, "10PM");
    assert.notEqual(again.id, s.id);
    await endFor(AGENT_FROM);
  });

  it("accepts start and end without a slash, in any letter case", async () => {
    for (const [start, end] of [["start", "end"], ["Start", "End"], ["START", "END"], ["  sTaRt \n", " eNd "], ["/start", "/End"]]) {
      await clearOutbox();
      await send(textMsg(AGENT_FROM, start));
      const [list] = await outbox();
      assert.equal(list?.type, "list", JSON.stringify(start));
      assert.ok(list.rows.some((r) => r.id === `GROUP_${GROUP}`));
      const s = await startSlot(AGENT_FROM, "6PM");
      await send(textMsg(AGENT_FROM, "A 1 2set"), textMsg(AGENT_FROM, "B 2 3set"));
      await clearOutbox();
      await send(textMsg(AGENT_FROM, end));
      assert.equal((await db.getSessionById(s.id)).status, "excel_ready", JSON.stringify(end));
      assert.deepEqual((await outbox()).map((m) => m.body), [completed("6PM", 2)]);
    }
    await clearOutbox();
    await send(textMsg(AGENT_FROM, "End"), textMsg(UNKNOWN_FROM, "start"), textMsg(UNKNOWN_FROM, "End"));
    const box = await outbox();
    assert.match(box.find((m) => m.to === AGENT_FROM).body, /No active session/);
    assert.equal(box.filter((m) => m.to === UNKNOWN_FROM && /not registered/i.test(m.body)).length, 2);
  });

  it("stores messages that only contain the words start or end", async () => {
    const s = await startSlot(AGENT_FROM, "6PM");
    const texts = ["end 45 10", "the end", "ending", "start 12", "restart", "A 5\nend"];
    await clearOutbox();
    await send(...texts.map((t) => textMsg(AGENT_FROM, t)));
    assert.deepEqual(await messageContents(s.id), texts);
    assert.deepEqual(await outbox(), []);
    await send(textMsg(AGENT_FROM, "end"));
  });

  it("tells users to send Start and End", async () => {
    await clearOutbox();
    await send(pick(AGENT_FROM, "TIME_6PM"));
    await startSlot(AGENT_FROM, "6PM");
    await startSlot(AGENT_FROM, "6PM");
    const bodies = (await outbox()).filter((m) => m.type === "text").map((m) => m.body);
    assert.match(bodies[0], /Start/);
    assert.match(bodies[1], /Send End when finished/);
    assert.match(bodies[2], /Send End first/);
    assert.ok(bodies.every((b) => !/\/(start|end)/.test(b)));
    await clearOutbox();
    await send(textMsg(AGENT_FROM, "end"));
    assert.deepEqual((await outbox()).map((m) => m.body), [completed("6PM", 0)]);
  });

  it("includes a message sent right before /end (per-sender order)", async () => {
    const s = await startSlot(AGENT_FROM, "1PM");
    await post(textMsg(AGENT_FROM, "LAST WORDS"));
    await post(textMsg(AGENT_FROM, "/end"));
    await post(textMsg(AGENT_FROM, "AFTER END"));
    await drain();
    const row = await db.getSessionById(s.id);
    assert.equal(row.status, "excel_ready");
    assert.deepEqual(excelColumnB(row.excel_path), ["LAST WORDS"]);
    assert.deepEqual(await messageContents(s.id), ["LAST WORDS"], "text after /end is not stored");
  });

  it("exports two sessions ended at the same moment, one after another", async () => {
    const a = await startSlot(AGENT_FROM, "3PM");
    const b = await startSlot(ADMIN_FROM, "6PM");
    await send(textMsg(AGENT_FROM, "AGENT ROW"), textMsg(ADMIN_FROM, "ADMIN ROW"));
    await clearOutbox();
    await Promise.all([post(textMsg(AGENT_FROM, "/end")), post(textMsg(ADMIN_FROM, "/end"))]);
    await drain();
    const ra = await db.getSessionById(a.id);
    const rb = await db.getSessionById(b.id);
    assert.equal(ra.status, "excel_ready");
    assert.equal(rb.status, "excel_ready");
    assert.deepEqual(excelColumnB(ra.excel_path), ["AGENT ROW"]);
    assert.deepEqual(excelColumnB(rb.excel_path), ["ADMIN ROW"]);
    const sent = Object.fromEntries((await outbox()).map((m) => [m.to, m.body]));
    assert.deepEqual(sent, { [AGENT_FROM]: completed("3PM", 1), [ADMIN_FROM]: completed("6PM", 1) });
  });

  it("retries a failed Excel build and succeeds on the next try", async () => {
    const s = await startSlot(AGENT_FROM, "8PM");
    await send(textMsg(AGENT_FROM, "RETRY ROW"));
    await json("/api/test/export-failures", { method: "POST", body: { count: 1 } });
    await endFor(AGENT_FROM);
    const row = await db.getSessionById(s.id);
    assert.equal(row.status, "excel_ready");
    assert.equal(row.export_state, "done");
    assert.equal(row.export_attempts, 1);
  });

  it("gives up after 3 failed builds and keeps the messages", async () => {
    const s = await startSlot(AGENT_FROM, "9PM");
    await send(textMsg(AGENT_FROM, "FAIL ROW"));
    await clearOutbox();
    await json("/api/test/export-failures", { method: "POST", body: { count: 3 } });
    await endFor(AGENT_FROM);
    const row = await db.getSessionById(s.id);
    assert.equal(row.status, "ended");
    assert.equal(row.export_state, "failed");
    assert.equal(row.export_attempts, 3);
    assert.deepEqual(await messageContents(s.id), ["FAIL ROW"], "messages are kept");
    assert.deepEqual(await outbox(), [{ to: AGENT_FROM, type: "text", body: completed("9PM", 1) }]);
    const again = await startSlot(AGENT_FROM, "9PM");
    assert.notEqual(again.id, s.id, "slot is free after a failed export");
    await endFor(AGENT_FROM);
  });

  it("finishes saved-but-unprocessed messages and queued exports after a restart", async () => {
    const s = await startSlot(AGENT_FROM, "10PM");
    const seeded = await json("/api/test/inbox-seed", {
      method: "POST",
      body: { message: textMsg(AGENT_FROM, "CRASHED BEFORE PROCESSING") },
    });
    assert.ok(seeded.body.id);
    assert.deepEqual(await messageContents(s.id), []);
    const queued = await json("/api/test/queue-export-only", {
      method: "POST",
      body: { sessionId: s.id },
    });
    assert.equal(queued.body.success, true);
    assert.equal((await db.getSessionById(s.id)).status, "ended");

    await clearOutbox();
    const rec = await json("/api/test/run-recovery", { method: "POST" });
    assert.equal(rec.status, 200);
    assert.ok(rec.body.inbox >= 1);
    assert.ok(rec.body.exports >= 1);

    const row = await db.getSessionById(s.id);
    assert.equal(row.status, "excel_ready");
    const { rows } = await db.pool.query(
      "SELECT processed_at FROM webhook_inbox WHERE id = $1",
      [seeded.body.id]
    );
    assert.ok(rows[0].processed_at, "inbox row marked processed");
    assert.ok(fs.existsSync(row.excel_path));
    assert.deepEqual(await outbox(), [], "recovered exports send nothing on WhatsApp");
  });

  it("still denies unknown numbers and marks their inbox rows processed", async () => {
    await clearOutbox();
    const m = textMsg(UNKNOWN_FROM, "hello");
    await send(m);
    const box = await outbox();
    assert.match(box[box.length - 1].body, /not registered/i);
    const { rows } = await db.pool.query(
      "SELECT processed_at, last_error FROM webhook_inbox WHERE wa_message_id = $1",
      [m.id]
    );
    assert.ok(rows[0].processed_at);
    assert.equal(rows[0].last_error, null);
  });

  it("leaves no unprocessed inbox rows for this run", async () => {
    const { rows } = await db.pool.query(
      "SELECT COUNT(*)::int AS n FROM webhook_inbox WHERE processed_at IS NULL"
    );
    assert.equal(rows[0].n, 0);
  });

  // ---------------- Change C: per-org throttled live updates ----------------

  it("rejects sockets without a valid token", async () => {
    await assert.rejects(connectSocket(""), /unauthorized/);
    await assert.rejects(connectSocket("not-a-real-token"), /unauthorized/);
  });

  it("puts admin, agent, manager and impersonation sockets in their own org room", async () => {
    const admin = await connectSocket(adminToken);
    sockets.push(admin.socket);
    assert.equal(admin.orgId, 1);

    const agentLogin = await json("/api/login", {
      method: "POST",
      body: { role: "agent", identifier: AGENT_USER, password: AGENT_PASS },
    });
    const agent = await connectSocket(agentLogin.body.token);
    sockets.push(agent.socket);
    assert.equal(agent.orgId, 1);

    const mgrLogin = await json("/api/login", {
      method: "POST",
      body: { role: "manager", identifier: MANAGER_USER, password: "load-mgr-pass" },
    });
    const mgr = await connectSocket(mgrLogin.body.token);
    sockets.push(mgr.socket);
    assert.equal(mgr.orgId, 1);

    const imp = await json(`/api/superadmin/orgs/${org2Id}/impersonate`, {
      method: "POST",
      headers: { "x-superadmin-token": saToken },
    });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    const impSock = await connectSocket(imp.body.token);
    sockets.push(impSock.socket);
    assert.equal(impSock.orgId, org2Id);
  });

  it("sends a 30-message burst as at most 2 updates, only to the sender's org", async () => {
    const org1 = await connectSocket(adminToken);
    const org2Login = await json("/api/login", {
      method: "POST",
      body: { role: "admin", identifier: ORG2_ADMIN, password: ORG2_PASS },
    });
    const org2 = await connectSocket(org2Login.body.token);
    sockets.push(org1.socket, org2.socket);
    assert.equal(org2.orgId, org2Id);

    await startSlot(AGENT_FROM, "1PM");
    await sleep(2300);
    org1.events.length = 0;
    org2.events.length = 0;

    const burstStart = Date.now();
    const posts = [];
    for (let i = 0; i < 30; i += 1) {
      posts.push(post(textMsg(AGENT_FROM, `BURST ${i}`)));
      await sleep(30);
    }
    await Promise.all(posts);
    await drain();
    await sleep(2600 - (Date.now() - burstStart));
    const within = org1.events.filter((t) => t - burstStart <= 2600).length;
    assert.ok(within >= 1 && within <= 2, `org1 got ${within} events in 2.6 s`);
    await sleep(2200);
    assert.ok(org1.events.length <= 3, `org1 got ${org1.events.length} events overall`);
    for (let i = 1; i < org1.events.length; i += 1) {
      assert.ok(org1.events[i] - org1.events[i - 1] >= 1900, "events at least ~2 s apart");
    }
    assert.equal(org2.events.length, 0, "other org gets nothing");
    const s = await latestSession("1PM");
    assert.equal(s.message_count, 30);
    await endFor(AGENT_FROM);

    // An admin edit in org 2 reaches org 2 only.
    await sleep(2300);
    org1.events.length = 0;
    org2.events.length = 0;
    const g = await json("/api/groups", {
      method: "POST",
      headers: { "x-auth-token": org2Login.body.token },
      body: { code: `O2${stamp}`.toUpperCase().slice(0, 14), times: ["1PM"] },
    });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    await sleep(700);
    assert.equal(org2.events.length, 1);
    assert.equal(org1.events.length, 0);
  });

  it("disconnects a disabled org's sockets and refuses new ones", async () => {
    const org2Login = await json("/api/login", {
      method: "POST",
      body: { role: "admin", identifier: ORG2_ADMIN, password: ORG2_PASS },
    });
    const live = await connectSocket(org2Login.body.token);
    sockets.push(live.socket);
    const disconnected = new Promise((r) => live.socket.on("disconnect", r));
    const upd = await json(`/api/superadmin/orgs/${org2Id}`, {
      method: "PATCH",
      headers: { "x-superadmin-token": saToken },
      body: { status: "disabled" },
    });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    await Promise.race([disconnected, sleep(2000).then(() => assert.fail("not disconnected"))]);
    await assert.rejects(connectSocket(org2Login.body.token), /disabled/);
  });
});
