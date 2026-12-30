import { DatabaseSync } from "node:sqlite";
import { BufferJSON, initAuthCreds, proto } from "baileys";

/** Baileys session storage in SQLite, with every value encrypted. */
export function openAuthStore(dbPath, cipher) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS auth_state (
      type TEXT NOT NULL,
      id TEXT NOT NULL,
      value BLOB NOT NULL,
      PRIMARY KEY (type, id)
    );
  `);
  const q = {
    get: db.prepare("SELECT value FROM auth_state WHERE type = ? AND id = ?"),
    put: db.prepare("INSERT INTO auth_state (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value"),
    del: db.prepare("DELETE FROM auth_state WHERE type = ? AND id = ?"),
    ids: db.prepare("SELECT id FROM auth_state WHERE type = ?"),
    all: db.prepare("SELECT id, value FROM auth_state WHERE type = ?"),
    clearKeys: db.prepare("DELETE FROM auth_state WHERE type <> '__creds'"),
    clearAll: db.prepare("DELETE FROM auth_state"),
  };
  const encode = (v) => cipher.encrypt(JSON.stringify(v, BufferJSON.replacer));
  const decode = (type, blob) => {
    const v = JSON.parse(cipher.decrypt(blob), BufferJSON.reviver);
    return type === "app-state-sync-key" && v ? proto.Message.AppStateSyncKeyData.fromObject(v) : v;
  };

  function load() {
    const row = q.get.get("__creds", "creds");
    const creds = row ? decode("__creds", row.value) : initAuthCreds();
    let active = true;
    const keys = {
      get(type, ids) {
        const out = {};
        if (!active) return out;
        for (const id of ids) {
          const r = q.get.get(type, String(id));
          if (r) out[id] = decode(type, r.value);
        }
        return out;
      },
      set(data) {
        if (!active) return;
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const type of Object.keys(data)) {
            for (const [id, value] of Object.entries(data[type] || {})) {
              if (value === null || value === undefined) q.del.run(type, id);
              else q.put.run(type, id, encode(value));
            }
          }
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
      clear() {
        if (active) q.clearKeys.run();
      },
      async *list(type) {
        if (!active) return;
        for (const r of q.all.all(type)) yield [r.id, decode(type, r.value)];
      },
      async *listIds(type) {
        if (!active) return;
        for (const r of q.ids.all(type)) yield r.id;
      },
    };
    return {
      state: { creds, keys },
      saveCreds() {
        if (active) q.put.run("__creds", "creds", encode(creds));
      },
      /** Stops late writes from a socket that is being thrown away. */
      release() {
        active = false;
      },
    };
  }

  return {
    load,
    wipe() {
      q.clearAll.run();
    },
    close() {
      db.close();
    },
  };
}
