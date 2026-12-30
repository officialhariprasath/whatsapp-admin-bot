/**
 * Audit trail for the message monitor: captured WhatsApp messages, their edits and deletions,
 * per-group cutoff times and disconnection gaps. Separate from every BillMaster table.
 * Captured evidence is append-only; the database refuses to change or remove it.
 */
const TZ = "Asia/Kolkata";
const OFFSET_MS = 330 * 60000; // India has no daylight saving
const DAY_MS = 86400000;
const FUTURE_SLACK_MS = 5 * 60000;
const ORDER_SLACK_MS = 60000;
const BACKFILL_MS = 3 * DAY_MS;
const MAX_CUTOFFS = 24;
const MAX_SESSION_NAME = 40;
const LOCK = 7340211;
const TYPES = ["message", "edit", "delete", "unreadable"];

const fail = (status, message) => Object.assign(new Error(message), { userStatus: status });

function parseCutoffs(input) {
  if (!Array.isArray(input)) throw fail(400, "Send a list of cutoff times.");
  if (input.length > MAX_CUTOFFS) throw fail(400, `A group can have at most ${MAX_CUTOFFS} cutoff times.`);
  for (const c of input) {
    if (typeof c !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(c)) throw fail(400, "Enter cutoff times as hours and minutes, for example 15:00.");
  }
  return [...new Set(input)].sort();
}

/** Sessions run back to back, so each one is defined by its end time and an optional name. */
function parseSessions(input) {
  if (!Array.isArray(input)) throw fail(400, "Send a list of sessions.");
  if (input.length > MAX_CUTOFFS) throw fail(400, `A group can have at most ${MAX_CUTOFFS} sessions.`);
  const seen = new Set();
  const out = input.map((s) => {
    if (!s || typeof s !== "object") throw fail(400, "Each session needs an end time.");
    const [cutoff] = parseCutoffs([s.cutoff]);
    if (seen.has(cutoff)) throw fail(400, `Two sessions end at ${cutoff}. Give each session its own end time.`);
    seen.add(cutoff);
    if (s.name !== undefined && s.name !== null && typeof s.name !== "string") throw fail(400, "Enter the session name as text.");
    const name = (s.name || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().toWellFormed();
    if (name.length > MAX_SESSION_NAME) throw fail(400, `Session names can have at most ${MAX_SESSION_NAME} characters.`);
    return { name, cutoff };
  });
  return out.sort((a, b) => (a.cutoff < b.cutoff ? -1 : 1));
}

const sessionsOf = (cutoffs, names) => cutoffs.map((cutoff) => ({ name: names?.[cutoff] || "", cutoff }));
/** The name of the session that ends at `cutoffAt`. */
const sessionName = (cutoffAt, names) => (cutoffAt ? names?.[new Date(cutoffAt + OFFSET_MS).toISOString().slice(11, 16)] || null : null);

/** The first cutoff strictly after `at`, rolling over to the next day. */
function nextCutoff(at, cutoffs) {
  if (!at || !cutoffs?.length) return null;
  const dayStart = Math.floor((at + OFFSET_MS) / DAY_MS) * DAY_MS - OFFSET_MS;
  let best = Infinity;
  for (const c of cutoffs) {
    const [h, m] = c.split(":").map(Number);
    let t = dayStart + (h * 60 + m) * 60000;
    if (t <= at) t += DAY_MS;
    if (t < best) best = t;
  }
  return best;
}

const plausible = (at, receivedAt) => Boolean(at) && at > Date.UTC(2020, 0, 1) && at <= receivedAt + FUTURE_SLACK_MS;

/** before | after | late | unknown | none */
function classify({ at, receivedAt, cutoffAt, sentAt, hasCutoffs = true }) {
  if (!cutoffAt) return hasCutoffs && !sentAt ? "unknown" : "none"; // no cutoff was set when the message arrived
  if (!plausible(at, receivedAt) || (sentAt && at < sentAt - ORDER_SLACK_MS)) return "unknown";
  if (at >= cutoffAt) return "after";
  return receivedAt >= cutoffAt ? "late" : "before";
}

/** true, false, or null when the two identities cannot be compared. */
function sameSender(a, b) {
  const x = a.filter((j) => j && j !== "unknown");
  const y = b.filter((j) => j && j !== "unknown");
  if (x.some((j) => y.includes(j))) return true;
  const server = (j) => j.split("@")[1];
  return x.some((j) => y.some((k) => server(j) === server(k))) ? false : null;
}

const ms = (d) => (d === null || d === undefined ? null : new Date(d).getTime());
const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString());
const str = (v, max = 70000) => (typeof v === "string" ? v.replace(/\u0000/g, "").slice(0, max).toWellFormed() : null);

function dayRange(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail(400, "Invalid date.");
  const start = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(start) || new Date(start).toISOString().slice(0, 10) !== date) throw fail(400, "Invalid date.");
  return [start - OFFSET_MS, start - OFFSET_MS + DAY_MS];
}

const EVIDENCE = ["id", "group_id", "type", "event_id", "target_id", "sender_id", "sender_alt", "sender_phone", "sender_name", "from_me",
  "target_sender", "target_sender_alt", "kind", "content", "note", "event_at", "received_at", "sort_at", "offline"];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS message_monitor_groups (
  id TEXT PRIMARY KEY,
  name TEXT,
  members INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  cutoffs TEXT[] NOT NULL DEFAULT '{}',
  cutoffs_updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS message_monitor_events (
  id BIGSERIAL PRIMARY KEY,
  group_id TEXT NOT NULL,
  type TEXT NOT NULL,
  event_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_alt TEXT,
  sender_phone TEXT,
  sender_name TEXT,
  from_me BOOLEAN NOT NULL DEFAULT FALSE,
  target_sender TEXT,
  target_sender_alt TEXT,
  kind TEXT,
  content TEXT,
  note TEXT,
  event_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL,
  sort_at TIMESTAMPTZ NOT NULL,
  offline BOOLEAN NOT NULL DEFAULT FALSE,
  linked BOOLEAN NOT NULL DEFAULT FALSE,
  hidden BOOLEAN NOT NULL DEFAULT FALSE,
  recovered TEXT,
  previous TEXT,
  cutoff_at TIMESTAMPTZ,
  timing TEXT,
  by_admin BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (group_id, type, event_id)
);
ALTER TABLE message_monitor_groups ADD COLUMN IF NOT EXISTS session_names JSONB NOT NULL DEFAULT '{}';
ALTER TABLE message_monitor_events ADD COLUMN IF NOT EXISTS session_name TEXT;
CREATE INDEX IF NOT EXISTS message_monitor_events_thread ON message_monitor_events (group_id, target_id);
CREATE INDEX IF NOT EXISTS message_monitor_events_feed ON message_monitor_events (sort_at DESC, id DESC) WHERE NOT hidden;
CREATE INDEX IF NOT EXISTS message_monitor_events_group_feed ON message_monitor_events (group_id, sort_at DESC, id DESC) WHERE NOT hidden;
CREATE OR REPLACE FUNCTION message_monitor_keep_evidence() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'message monitor history cannot be deleted'; END IF;
  IF (${EVIDENCE.map((c) => `OLD.${c}`).join(", ")}) IS DISTINCT FROM (${EVIDENCE.map((c) => `NEW.${c}`).join(", ")}) THEN
    RAISE EXCEPTION 'message monitor history cannot be changed';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'message_monitor_keep_evidence' AND tgrelid = 'message_monitor_events'::regclass) THEN
    CREATE TRIGGER message_monitor_keep_evidence BEFORE UPDATE OR DELETE ON message_monitor_events
      FOR EACH ROW EXECUTE PROCEDURE message_monitor_keep_evidence();
    CREATE TRIGGER message_monitor_keep_all BEFORE TRUNCATE ON message_monitor_events
      FOR EACH STATEMENT EXECUTE PROCEDURE message_monitor_keep_evidence();
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS message_monitor_secrets (
  group_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  secret TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, target_id)
);
CREATE TABLE IF NOT EXISTS message_monitor_gaps (
  id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  reason TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS message_monitor_one_gap ON message_monitor_gaps ((TRUE)) WHERE ended_at IS NULL;
CREATE TABLE IF NOT EXISTS message_monitor_state (
  slot INTEGER PRIMARY KEY,
  up BOOLEAN NOT NULL,
  seen_at TIMESTAMPTZ NOT NULL
);
`;

const COLS = {
  group_id: "text", type: "text", event_id: "text", target_id: "text", sender_id: "text", sender_alt: "text",
  sender_phone: "text", sender_name: "text", from_me: "boolean", target_sender: "text", target_sender_alt: "text",
  kind: "text", content: "text", note: "text", event_at: "timestamptz", received_at: "timestamptz", sort_at: "timestamptz",
  offline: "boolean", linked: "boolean", hidden: "boolean", recovered: "text", previous: "text", cutoff_at: "timestamptz",
  timing: "text", by_admin: "boolean", session_name: "text",
};
const DERIVED = ["linked", "hidden", "recovered", "previous", "cutoff_at", "timing", "by_admin", "session_name"];
const NAMES = Object.keys(COLS);
const INSERT = `INSERT INTO message_monitor_events (${NAMES.join(",")})
  SELECT ${NAMES.join(",")} FROM jsonb_to_recordset($1::jsonb) AS r(${NAMES.map((c) => `${c} ${COLS[c]}`).join(",")})
  ON CONFLICT (group_id, type, event_id) DO NOTHING`;
const UPDATE = `UPDATE message_monitor_events e SET ${DERIVED.map((c) => `${c} = r.${c}`).join(",")}
  FROM jsonb_to_recordset($1::jsonb) AS r(id bigint, ${DERIVED.map((c) => `${c} ${COLS[c]}`).join(",")}) WHERE e.id = r.id`;
const TIMES = ["event_at", "received_at", "sort_at", "cutoff_at"];

const fromDb = (r) => {
  for (const c of TIMES) r[c] = ms(r[c]);
  return r;
};
const toDb = (r) => {
  const o = { ...r };
  for (const c of TIMES) o[c] = iso(r[c]);
  return o;
};
const who = (r) => [r.sender_id, r.sender_alt];
const textOf = (r) => (r.recovered ?? r.content);

/** Recomputes how every event of one message relates to its original. */
function judge(thread, cutoffs, fresh) {
  const orig = thread.find((r) => r.type === "message");
  const changes = thread.filter((r) => r.type === "edit" || r.type === "delete").sort((a, b) => a.sort_at - b.sort_at || a.order - b.order);
  const readable = new Set(thread.filter((r) => r.type !== "unreadable").map((r) => r.event_id));
  for (const r of thread) if (r.type === "unreadable" && readable.has(r.event_id)) r.hidden = true;
  if (!orig) return;
  let current = orig.content;
  const deleted = new Set();
  for (const r of changes) {
    const same = orig.from_me && r.from_me ? true : sameSender(who(orig), who(r));
    if (r.type === "edit" && same === false) r.hidden = true;
    if (r.type === "delete") {
      r.by_admin = same === false || (same === null && sameSender(who(r), [r.target_sender, r.target_sender_alt]) === false);
      // A deletion claimed by someone else never hides the author's own.
      r.hidden = deleted.has(false) || deleted.has(r.by_admin);
      deleted.add(r.by_admin);
    }
    if (r.hidden) continue;
    if (!r.linked || fresh.has(r)) {
      r.linked = true;
      r.cutoff_at = orig.cutoff_at;
      r.session_name = orig.session_name ?? null;
      r.timing = classify({ at: r.event_at, receivedAt: r.received_at, cutoffAt: orig.cutoff_at, sentAt: orig.sent, hasCutoffs: cutoffs.length > 0 });
    }
    r.previous = current;
    if (r.type === "edit" && textOf(r) !== null) current = textOf(r);
  }
}

function createMonitorAudit(pool, { now = Date.now } = {}) {
  let ready = null;
  let queue = Promise.resolve();

  async function tx(fn) {
    const client = await pool.connect();
    const lost = () => {}; // the running query reports the failure
    client.on("error", lost);
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK]);
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.removeListener("error", lost);
      client.release();
    }
  }

  function init() {
    ready ||= (async () => {
      await tx((c) => c.query(SCHEMA));
      // WhatsApp only allows edits for a short while, so old decryption secrets are not needed.
      await pool.query("DELETE FROM message_monitor_secrets WHERE created_at < NOW() - INTERVAL '7 days'");
    })().catch((err) => {
      ready = null;
      throw err;
    });
    return ready;
  }

  function serial(fn) {
    const run = queue.then(async () => {
      await init();
      const before = version;
      const out = await tx(fn);
      if (version !== before) version += 1; // counts read before the commit are stale
      return out;
    });
    queue = run.catch(() => {});
    return run;
  }

  const key = (g, t) => `${g}\u0001${t}`;

  async function loadThreads(c, pairs) {
    const threads = new Map();
    if (!pairs.length) return threads;
    const { rows } = await c.query(
      `SELECT e.* FROM message_monitor_events e JOIN unnest($1::text[], $2::text[]) AS p(g, t) ON e.group_id = p.g AND e.target_id = p.t ORDER BY e.id`,
      [pairs.map((p) => p[0]), pairs.map((p) => p[1])]
    );
    for (const r of rows) {
      fromDb(r);
      r.order = Number(r.id);
      r.sent = plausible(r.event_at, r.received_at) ? r.event_at : null;
      r.before = JSON.stringify(DERIVED.map((d) => r[d]));
      const k = key(r.group_id, r.target_id);
      if (!threads.has(k)) threads.set(k, []);
      threads.get(k).push(r);
    }
    return threads;
  }

  async function save(c, threads) {
    const inserts = [];
    const updates = [];
    for (const t of threads.values()) {
      for (const r of t) {
        if (r.id === undefined) inserts.push(r);
        else if (r.before !== JSON.stringify(DERIVED.map((d) => r[d]))) updates.push(toDb(r));
      }
    }
    inserts.sort((a, b) => a.order - b.order);
    if (inserts.length) await c.query(INSERT, [JSON.stringify(inserts.map(toDb))]);
    if (updates.length) await c.query(UPDATE, [JSON.stringify(updates)]);
    if (inserts.length || updates.length) version += 1;
    return inserts.length;
  }

  /** Stores a batch of captured events. Redelivered events are ignored. */
  function ingest(events) {
    const list = (Array.isArray(events) ? events : []).filter(
      (e) => e && typeof e.groupId === "string" && e.groupId.endsWith("@g.us") && typeof e.waId === "string" && e.waId
    );
    if (!list.length) return Promise.resolve(0);
    return serial(async (c) => {
      const groupIds = [...new Set(list.map((e) => e.groupId))];
      await c.query("INSERT INTO message_monitor_groups (id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", [groupIds]);
      const { rows: groups } = await c.query("SELECT id, cutoffs, session_names FROM message_monitor_groups WHERE id = ANY($1)", [groupIds]);
      const cutoffs = new Map(groups.map((g) => [g.id, g.cutoffs]));
      const names = new Map(groups.map((g) => [g.id, g.session_names]));

      const pairs = new Map();
      for (const e of list) {
        const t = e.targetId || e.waId;
        pairs.set(key(e.groupId, t), [e.groupId, t]);
        pairs.set(key(e.groupId, e.waId), [e.groupId, e.waId]);
      }
      const threads = await loadThreads(c, [...pairs.values()]);
      const thread = (g, t) => {
        const k = key(g, t);
        if (!threads.has(k)) threads.set(k, []);
        return threads.get(k);
      };
      const seen = new Set();
      const { rows: known } = await c.query(
        `SELECT e.group_id, e.type, e.event_id FROM message_monitor_events e
         JOIN unnest($1::text[], $2::text[]) AS p(g, i) ON e.group_id = p.g AND e.type = ANY($3::text[]) AND e.event_id = p.i`,
        [list.map((e) => e.groupId), list.map((e) => e.waId), TYPES]
      );
      const readable = new Set();
      for (const r of known) {
        seen.add(`${r.group_id}\u0001${r.type}\u0001${r.event_id}`);
        if (r.type !== "unreadable") readable.add(key(r.group_id, r.event_id));
      }
      const clearStub = (g, id) => {
        for (const r of threads.get(key(g, id)) || []) if (r.type === "unreadable" && r.event_id === id) r.hidden = true;
      };

      const fresh = new Set();
      const secrets = [];
      let order = Number.MAX_SAFE_INTEGER - list.length - 1;
      for (const e of list) {
        if (e.type === "resolved") {
          clearStub(e.groupId, e.waId);
          continue;
        }
        if (e.type === "recovered") {
          const r = thread(e.groupId, e.targetId).find((x) => x.type === "edit" && x.event_id === e.waId);
          if (r && r.content === null && r.recovered === null) r.recovered = str(e.text);
          continue;
        }
        if (!TYPES.includes(e.type)) continue;
        const change = e.type === "edit" || e.type === "delete";
        if (change && (typeof e.targetId !== "string" || !e.targetId)) continue;
        const id = `${e.groupId}\u0001${e.type}\u0001${e.waId}`;
        if (seen.has(id)) continue;
        if (e.type === "unreadable" && readable.has(key(e.groupId, e.waId))) continue;
        seen.add(id);
        if (e.type !== "unreadable") {
          readable.add(key(e.groupId, e.waId));
          clearStub(e.groupId, e.waId);
        }
        const received = Number.isFinite(e.receivedAt) ? e.receivedAt : now();
        const at = Number.isFinite(e.at) && e.at > 0 && e.at < 8.64e15 ? e.at : null;
        const good = plausible(at, received) ? at : null;
        const cuts = cutoffs.get(e.groupId) || [];
        const cutoffAt = e.type === "message" ? nextCutoff(good, cuts) : null;
        const r = {
          group_id: e.groupId,
          type: e.type,
          event_id: str(e.waId, 200),
          target_id: str(change ? e.targetId : e.waId, 200),
          sender_id: str(e.senderId, 200) || "unknown",
          sender_alt: str(e.senderAlt, 200),
          sender_phone: str(e.senderPhone, 40),
          sender_name: str(e.senderName, 200),
          from_me: Boolean(e.fromMe),
          target_sender: str(e.targetSender, 200),
          target_sender_alt: str(e.targetSenderAlt, 200),
          kind: e.type === "message" ? str(e.kind, 20) || "other" : null,
          content: str(e.text),
          note: str(e.note, 60),
          event_at: at,
          received_at: received,
          sort_at: good ?? received,
          offline: Boolean(e.offline),
          linked: e.type === "message",
          hidden: false,
          recovered: null,
          previous: null,
          cutoff_at: cutoffAt,
          session_name: sessionName(cutoffAt, names.get(e.groupId)),
          timing: change ? "unknown" : e.type === "message" && !good && cuts.length ? "unknown" : null,
          by_admin: e.type === "delete" && sameSender([e.senderId, e.senderAlt], [e.targetSender, e.targetSenderAlt]) === false,
          sent: good,
          order: (order += 1),
        };
        thread(r.group_id, r.target_id).push(r);
        fresh.add(r);
        if (e.type === "message" && typeof e.secret === "string") secrets.push([r.group_id, r.target_id, e.secret]);
      }
      for (const t of threads.values()) if (t.length) judge(t, cutoffs.get(t[0].group_id) || [], fresh);
      const n = await save(c, threads);
      if (secrets.length) {
        await c.query(
          `INSERT INTO message_monitor_secrets (group_id, target_id, secret) SELECT * FROM unnest($1::text[], $2::text[], $3::text[]) ON CONFLICT DO NOTHING`,
          [0, 1, 2].map((i) => secrets.map((s) => s[i]))
        );
      }
      return n;
    });
  }

  async function lookup(groupId, waId) {
    await init();
    await queue;
    const { rows } = await pool.query(
      `SELECT e.sender_id, e.sender_alt, s.secret FROM message_monitor_events e
       LEFT JOIN message_monitor_secrets s ON s.group_id = e.group_id AND s.target_id = e.target_id
       WHERE e.group_id = $1 AND e.type = 'message' AND e.event_id = $2`,
      [groupId, waId]
    );
    return rows[0] ? { senderId: rows[0].sender_id, senderAlt: rows[0].sender_alt, secret: rows[0].secret } : null;
  }

  function syncGroups(groups) {
    const list = (Array.isArray(groups) ? groups : []).filter((g) => typeof g?.id === "string");
    return serial(async (c) => {
      const ids = list.map((g) => g.id);
      await c.query(
        `INSERT INTO message_monitor_groups (id, name, members, active)
         SELECT i, n, m, TRUE FROM unnest($1::text[], $2::text[], $3::int[]) AS u(i, n, m)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, members = EXCLUDED.members, active = TRUE`,
        [ids, list.map((g) => str(g.name, 300)), list.map((g) => Math.trunc(Number(g.members)) || 0)]
      );
      await c.query("UPDATE message_monitor_groups SET active = FALSE WHERE active AND NOT (id = ANY($1))", [ids]);
    });
  }

  /**
   * New cutoffs apply to messages captured from now on. Messages from the last three days
   * that were captured while the group had no cutoff get one too.
   */
  function setCutoffs(groupId, input) {
    return saveCutoffs(groupId, parseCutoffs(input), null);
  }

  function setSessions(groupId, input) {
    const list = parseSessions(input);
    return saveCutoffs(groupId, list.map((s) => s.cutoff), Object.fromEntries(list.map((s) => [s.cutoff, s.name])));
  }

  function saveCutoffs(groupId, cuts, given) {
    return serial(async (c) => {
      const { rows } = await c.query("SELECT cutoffs, session_names FROM message_monitor_groups WHERE id = $1", [groupId]);
      if (!rows[0]) throw fail(404, "Group not found.");
      // Plain cutoff lists keep the names of the times that remain.
      const source = given || rows[0].session_names || {};
      const names = Object.fromEntries(cuts.filter((t) => source[t]).map((t) => [t, source[t]]));
      await c.query("UPDATE message_monitor_groups SET cutoffs = $2, session_names = $3::jsonb, cutoffs_updated_at = NOW() WHERE id = $1", [groupId, cuts, JSON.stringify(names)]);
      let applied = 0;
      if (cuts.length && !rows[0].cutoffs.length) {
        const { rows: open } = await c.query(
          `SELECT target_id FROM message_monitor_events WHERE group_id = $1 AND type = 'message' AND cutoff_at IS NULL AND sort_at >= $2`,
          [groupId, iso(now() - BACKFILL_MS)]
        );
        const threads = await loadThreads(c, open.map((r) => [groupId, r.target_id]));
        for (const t of threads.values()) {
          const orig = t.find((r) => r.type === "message");
          orig.cutoff_at = nextCutoff(orig.sent, cuts);
          orig.session_name = sessionName(orig.cutoff_at, names);
          if (orig.cutoff_at) applied += 1;
          else orig.timing = "unknown";
          judge(t, cuts, new Set(t));
        }
        await save(c, threads);
      }
      return { id: groupId, cutoffs: cuts, sessions: sessionsOf(cuts, names), applied };
    });
  }

  const openGap = (c, at, reason) =>
    c.query("INSERT INTO message_monitor_gaps (started_at, reason) VALUES ($1, $2) ON CONFLICT DO NOTHING", [iso(at), reason]);
  const setState = (c, up, at) =>
    c.query(
      "INSERT INTO message_monitor_state (slot, up, seen_at) VALUES (1, $1, $2) ON CONFLICT (slot) DO UPDATE SET up = EXCLUDED.up, seen_at = EXCLUDED.seen_at",
      [up, iso(at)]
    );

  /** Records a connection change: up | down | beat | boot. */
  function link(state, reason = "lost", at = now()) {
    return serial(async (c) => {
      const { rows } = await c.query("SELECT up, seen_at FROM message_monitor_state WHERE slot = 1");
      const was = rows[0];
      if (state === "up") {
        await c.query("UPDATE message_monitor_gaps SET ended_at = GREATEST(started_at, $1) WHERE ended_at IS NULL", [iso(at)]);
        await setState(c, true, at);
      } else if (state === "beat") {
        if (was?.up) await setState(c, true, at);
      } else if (was?.up) {
        await openGap(c, state === "boot" ? ms(was.seen_at) : at, state === "boot" ? "restart" : reason);
        await setState(c, false, at);
      } else if (state === "down" && was && ["logged_out", "manual", "stopped"].includes(reason)) {
        // A reconnect attempt that ended for good.
        await c.query("UPDATE message_monitor_gaps SET reason = $1 WHERE ended_at IS NULL", [reason]);
      }
    });
  }

  const shape = (r) => ({
    id: String(r.id),
    groupId: r.group_id,
    groupName: r.group_name || "Unknown group",
    type: r.type,
    kind: r.kind || r.orig_kind || null,
    sender: { name: r.sender_name, phone: r.sender_phone, me: r.from_me },
    author: r.orig_id ? { name: r.orig_name, phone: r.orig_phone, me: r.orig_me } : null,
    text: textOf(r),
    previous: r.previous,
    linked: r.linked,
    note: r.recovered !== null && r.recovered !== undefined ? null : r.note,
    at: iso(ms(r.event_at)),
    receivedAt: iso(ms(r.received_at)),
    cutoffAt: iso(ms(r.cutoff_at)),
    session: r.session_name || null,
    timing: r.timing,
    byAdmin: r.by_admin,
    offline: r.offline,
    edited: Boolean(r.edited),
    deleted: Boolean(r.deleted),
  });

  const SELECT = `SELECT e.*, g.name AS group_name, o.id AS orig_id, o.kind AS orig_kind, o.sender_name AS orig_name,
      o.sender_phone AS orig_phone, o.from_me AS orig_me
    FROM message_monitor_events e
    LEFT JOIN message_monitor_groups g ON g.id = e.group_id
    LEFT JOIN message_monitor_events o ON e.linked AND o.group_id = e.group_id AND o.type = 'message' AND o.event_id = e.target_id`;

  function filters(q) {
    const one = (k) => (typeof q[k] === "string" ? q[k].trim() : "");
    const params = [];
    const add = (v) => `$${params.push(v)}`;
    const where = ["NOT e.hidden"];
    if (one("group")) where.push(`e.group_id = ${add(str(one("group"), 200))}`);
    if (one("date")) {
      const [a, b] = dayRange(one("date"));
      where.push(`e.sort_at >= ${add(iso(a))} AND e.sort_at < ${add(iso(b))}`);
    }
    const sender = str(one("sender"), 100);
    if (sender) {
      const p = add(`%${sender.replace(/[\\%_]/g, "\\$&")}%`);
      const digits = sender.replace(/[\s()+-]/g, "");
      const d = /^\d{3,}$/.test(digits) ? add(`%${digits}%`) : p;
      where.push(`(e.sender_name ILIKE ${p} OR e.sender_phone ILIKE ${d} OR o.sender_name ILIKE ${p} OR o.sender_phone ILIKE ${d})`);
    }
    return { where, params, add, one };
  }

  const countCache = new Map();
  let version = 0;
  async function count(sql, params) {
    const k = sql + JSON.stringify(params);
    const hit = countCache.get(k);
    if (hit && hit.version === version && Date.now() - hit.at < 60000) return hit.result;
    const v = version;
    const result = await pool.query(sql, params);
    if (countCache.size > 50) countCache.clear();
    countCache.set(k, { version: v, at: Date.now(), result });
    return result;
  }

  async function activity(q = {}) {
    await init();
    const f = filters(q);
    const countSql = `SELECT
        COUNT(*) FILTER (WHERE e.type = 'message')::int AS messages,
        COUNT(DISTINCT (e.group_id, e.target_id)) FILTER (WHERE e.type = 'edit')::int AS edits,
        COUNT(DISTINCT (e.group_id, e.target_id)) FILTER (WHERE e.type = 'delete')::int AS deletes,
        COUNT(*) FILTER (WHERE e.timing = 'after')::int AS after
      FROM message_monitor_events e
      ${f.one("sender") ? "LEFT JOIN message_monitor_events o ON e.linked AND o.group_id = e.group_id AND o.type = 'message' AND o.event_id = e.target_id" : ""}
      WHERE ${f.where.join(" AND ")}`;
    const countParams = [...f.params];

    const type = f.one("type");
    if (type === "changes") f.where.push("e.type IN ('edit', 'delete')");
    else if (TYPES.includes(type)) f.where.push(`e.type = ${f.add(type)}`);
    else if (type) throw fail(400, "Invalid type.");
    if (f.one("after") === "1") f.where.push("e.timing = 'after'");
    const cursor = f.one("before");
    if (cursor) {
      const m = /^(\d{1,15})\.(\d{1,18})$/.exec(cursor);
      if (!m) throw fail(400, "Invalid page.");
      f.where.push(`(e.sort_at, e.id) < (${f.add(iso(Number(m[1])))}::timestamptz, ${f.add(m[2])}::bigint)`);
    }
    const limit = Math.min(Math.max(parseInt(f.one("limit"), 10) || 50, 1), 100);
    const [{ rows }, counts] = await Promise.all([
      pool.query(
        `SELECT x.*,
           EXISTS (SELECT 1 FROM message_monitor_events c WHERE x.type = 'message' AND c.group_id = x.group_id AND c.target_id = x.target_id AND c.type = 'edit' AND NOT c.hidden) AS edited,
           EXISTS (SELECT 1 FROM message_monitor_events c WHERE x.type = 'message' AND c.group_id = x.group_id AND c.target_id = x.target_id AND c.type = 'delete' AND NOT c.hidden) AS deleted
         FROM (${SELECT} WHERE ${f.where.join(" AND ")} ORDER BY e.sort_at DESC, e.id DESC LIMIT ${limit + 1}) x
         ORDER BY x.sort_at DESC, x.id DESC`,
        f.params
      ),
      cursor ? null : count(countSql, countParams),
    ]);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(shape),
      next: rows.length > limit ? `${ms(last.sort_at)}.${last.id}` : null,
      counts: counts ? counts.rows[0] : null,
    };
  }

  async function history(id) {
    if (!/^\d{1,18}$/.test(String(id))) throw fail(404, "Message not found.");
    await init();
    const { rows: hit } = await pool.query("SELECT group_id, target_id, type FROM message_monitor_events WHERE id = $1 AND NOT hidden", [id]);
    if (!hit[0]) throw fail(404, "Message not found.");
    const { rows } = await pool.query(
      `${SELECT} WHERE e.group_id = $1 AND e.target_id = $2 AND NOT e.hidden
       ORDER BY (e.type IN ('message', 'unreadable')) DESC, e.sort_at, e.id LIMIT 500`,
      [hit[0].group_id, hit[0].target_id]
    );
    const items = rows.map(shape);
    const original = items.find((i) => i.type === "message") || null;
    return { groupName: items[0]?.groupName, original, events: items };
  }

  async function overview() {
    await init();
    const [groups, gaps] = await Promise.all([
      pool.query(
        `SELECT id, name, members, active, cutoffs, session_names FROM message_monitor_groups g
         WHERE active OR cardinality(cutoffs) > 0 OR EXISTS (SELECT 1 FROM message_monitor_events e WHERE e.group_id = g.id)
         ORDER BY active DESC, LOWER(COALESCE(name, 'zzz')), id`
      ),
      pool.query("SELECT id, started_at, ended_at, reason FROM message_monitor_gaps ORDER BY started_at DESC, id DESC LIMIT 30"),
    ]);
    return {
      timezone: TZ,
      groups: groups.rows.map(({ session_names, ...g }) => ({ ...g, name: g.name || "Unknown group", sessions: sessionsOf(g.cutoffs, session_names) })),
      gaps: gaps.rows.map((g) => ({ id: String(g.id), startedAt: iso(ms(g.started_at)), endedAt: iso(ms(g.ended_at)), reason: g.reason })),
    };
  }

  return { init, ingest, lookup, syncGroups, setCutoffs, setSessions, link, activity, history, overview, drain: () => queue };
}

module.exports = { createMonitorAudit, nextCutoff, classify, parseCutoffs, parseSessions, sameSender };
