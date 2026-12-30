/**
 * Durable storage for the message monitor's encrypted WhatsApp session.
 * Rows arrive already encrypted. Only the newest BillMaster instance may write,
 * so an outgoing instance during a deploy cannot overwrite the incoming one.
 */
const crypto = require("crypto");

function createMonitorStore(pool, { owner = crypto.randomUUID() } = {}) {
  let ready = null;
  let queue = Promise.resolve();

  function init() {
    ready ||= (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS message_monitor_auth (
        type TEXT NOT NULL,
        id TEXT NOT NULL,
        value BYTEA NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (type, id)
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS message_monitor_owner (
        slot INTEGER PRIMARY KEY,
        owner TEXT NOT NULL
      )`);
      await pool.query(
        "INSERT INTO message_monitor_owner (slot, owner) VALUES (1, $1) ON CONFLICT (slot) DO UPDATE SET owner = EXCLUDED.owner",
        [owner]
      );
      await pool.query("DELETE FROM message_monitor_auth WHERE type = 'message-secret' AND updated_at < NOW() - INTERVAL '30 days'");
    })().catch((err) => {
      ready = null;
      throw err;
    });
    return ready;
  }

  async function isOwner() {
    await init();
    const { rows } = await pool.query("SELECT owner FROM message_monitor_owner WHERE slot = 1");
    return rows[0]?.owner === owner;
  }

  async function hasSession() {
    await init();
    const { rowCount } = await pool.query("SELECT 1 FROM message_monitor_auth WHERE type = '__creds' LIMIT 1");
    return rowCount > 0;
  }

  async function load() {
    await init();
    await queue;
    const { rows } = await pool.query("SELECT type, id, value FROM message_monitor_auth");
    return rows.map((r) => [r.type, r.id, r.value.toString("base64")]);
  }

  async function apply({ wipe, rows }) {
    await init();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const own = await client.query("SELECT owner FROM message_monitor_owner WHERE slot = 1 FOR UPDATE");
      if (own.rows[0]?.owner !== owner) {
        await client.query("ROLLBACK");
        return false;
      }
      if (wipe) await client.query("DELETE FROM message_monitor_auth");
      const dels = rows.filter((r) => r[2] === null);
      const puts = rows.filter((r) => r[2] !== null);
      if (dels.length) {
        await client.query(
          "DELETE FROM message_monitor_auth a USING unnest($1::text[], $2::text[]) AS d(type, id) WHERE a.type = d.type AND a.id = d.id",
          [dels.map((r) => r[0]), dels.map((r) => r[1])]
        );
      }
      if (puts.length) {
        await client.query(
          `INSERT INTO message_monitor_auth (type, id, value)
           SELECT t, i, decode(v, 'base64') FROM unnest($1::text[], $2::text[], $3::text[]) AS u(t, i, v)
           ON CONFLICT (type, id) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [puts.map((r) => r[0]), puts.map((r) => r[1]), puts.map((r) => r[2])]
        );
      }
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Applies batches in order. Resolves false when another instance has taken over. */
  function save(batch) {
    const run = queue.then(async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await apply(batch);
        } catch (err) {
          if (attempt >= 4) throw err;
          await new Promise((r) => setTimeout(r, 500 * attempt));
        }
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  return { isOwner, hasSession, load, save, drain: () => queue };
}

/** Uses MONITOR_SESSION_KEY when given, otherwise derives a key from the database credentials. */
function monitorSessionKey(env) {
  if (env.MONITOR_SESSION_KEY) {
    const k = env.MONITOR_SESSION_KEY.trim();
    return /^[0-9a-f]{64}$/i.test(k) ? k : crypto.createHash("sha256").update(k).digest("hex");
  }
  const material = env.DATABASE_URL || `${env.DB_USER}:${env.DB_PASSWORD}@${env.DB_NAME}`;
  return Buffer.from(crypto.hkdfSync("sha256", material, "billmaster", "message-monitor-session", 32)).toString("hex");
}

module.exports = { createMonitorStore, monitorSessionKey };
