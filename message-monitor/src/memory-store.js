import { BufferJSON, initAuthCreds, proto } from "baileys";

const CREDS = "__creds";

/**
 * Baileys session storage held in memory, with encrypted changes sent to `persist`.
 * Used on hosts whose disk is wiped on restart; the parent process saves the rows.
 * `rows` is [[type, id, base64]]; `persist` receives [[type, id, base64 | null]] or { wipe: true }.
 */
export function openMemoryStore(rows, cipher, persist) {
  const data = new Map();
  let pending = new Map();
  let wiped = false;
  let scheduled = false;

  const bucket = (type) => {
    if (!data.has(type)) data.set(type, new Map());
    return data.get(type);
  };
  for (const [type, id, b64] of rows) bucket(type).set(id, Buffer.from(b64, "base64"));
  const savedCreds = bucket(CREDS).get("creds");
  if (savedCreds) {
    try {
      cipher.decrypt(savedCreds);
    } catch {
      // The encryption key changed, so this session can never be read again.
      data.clear();
      persist({ wipe: true, rows: [] });
    }
  }

  function flush() {
    scheduled = false;
    if (!wiped && !pending.size) return;
    const batch = { wipe: wiped, rows: [...pending.values()] };
    pending = new Map();
    wiped = false;
    persist(batch);
  }
  function record(type, id, value) {
    pending.set(`${type}\u0000${id}`, [type, id, value]);
    if (!scheduled) {
      scheduled = true;
      setImmediate(flush);
    }
  }
  function put(type, id, v) {
    const blob = cipher.encrypt(JSON.stringify(v, BufferJSON.replacer));
    bucket(type).set(id, blob);
    record(type, id, blob.toString("base64"));
  }
  function del(type, id) {
    if (bucket(type).delete(id)) record(type, id, null);
  }
  const decode = (type, blob) => {
    const v = JSON.parse(cipher.decrypt(blob), BufferJSON.reviver);
    return type === "app-state-sync-key" && v ? proto.Message.AppStateSyncKeyData.fromObject(v) : v;
  };

  function load() {
    const row = bucket(CREDS).get("creds");
    const creds = row ? decode(CREDS, row) : initAuthCreds();
    let active = true;
    const keys = {
      get(type, ids) {
        const out = {};
        if (!active) return out;
        for (const id of ids) {
          const blob = bucket(type).get(String(id));
          if (blob) out[id] = decode(type, blob);
        }
        return out;
      },
      set(changes) {
        if (!active) return;
        for (const type of Object.keys(changes)) {
          for (const [id, value] of Object.entries(changes[type] || {})) {
            if (value === null || value === undefined) del(type, id);
            else put(type, id, value);
          }
        }
      },
      clear() {
        if (!active) return;
        for (const [type, map] of data) if (type !== CREDS) for (const id of [...map.keys()]) del(type, id);
      },
      async *list(type) {
        if (!active) return;
        for (const [id, blob] of [...bucket(type)]) yield [id, decode(type, blob)];
      },
      async *listIds(type) {
        if (!active) return;
        yield* [...bucket(type).keys()];
      },
    };
    return {
      state: { creds, keys },
      saveCreds() {
        if (active) put(CREDS, "creds", creds);
      },
      release() {
        active = false;
      },
    };
  }

  return {
    load,
    wipe() {
      data.clear();
      pending = new Map();
      wiped = true;
      flush();
    },
    flush,
    close: flush,
  };
}
