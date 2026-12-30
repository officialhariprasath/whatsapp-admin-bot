const LOGGED_OUT = 401;
const RESTART_REQUIRED = 515;
const FATAL = {
  401: "This device was logged out from WhatsApp. Connect again to link it.",
  403: "WhatsApp refused this connection. Check the account on your phone.",
  411: "WhatsApp reported a device mismatch. Connect again to retry.",
  440: "Another connection took over this session. Connect again to retry.",
};

const PAIR_EXPIRED = "The pairing code expired. Request a new one.";
const PAIR_FAILED = "WhatsApp could not finish linking. Request a new code and try again.";
const FORGET_HINT = "Disconnected here. Also remove this device under Linked devices on your phone.";
const UNREACHABLE = "Could not reach WhatsApp. Check the internet connection and try again.";
const GROUP_RETRY_MS = [15000, 30000, 60000, 120000, 300000];

// creds.registered is set midway through code pairing, so only a signed account counts.
export const isLinked = (creds) => Boolean(creds?.me?.id && creds.account);

const fail = (status, message) => Object.assign(new Error(message), { status });

export function normalizePhone(input) {
  const raw = typeof input === "string" ? input.trim() : "";
  const digits = /^\+?[\d\s().-]+$/.test(raw) ? raw.replace(/\D/g, "") : "";
  if (!/^[1-9]\d{7,14}$/.test(digits)) throw fail(400, "Enter the full phone number with country code, for example 919876543210.");
  return digits;
}

function pairErrorMessage(err) {
  const text = `${err?.message || ""} ${err?.data ?? ""}`;
  if (/rate-overlimit|\b429\b/.test(text)) return "Too many pairing attempts. Wait a few minutes and try again.";
  return "WhatsApp could not create a pairing code. Check the number and try again.";
}

function phoneFromJid(jid) {
  const user = String(jid || "").split("@")[0].split(":")[0];
  return /^\d+$/.test(user) ? `+${user}` : null;
}

const accountOf = (creds) => (isLinked(creds) ? { phone: phoneFromJid(creds.me.id), name: creds.me.name || null } : null);

function summarizeGroups(map) {
  return Object.values(map || {})
    .filter((g) => g?.id && !g.isCommunity)
    .map((g) => ({
      id: g.id,
      name: g.subject || "Unnamed group",
      members: Number(g.size) || g.participants?.length || 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Owns the single WhatsApp connection.
 * status: disconnected | connecting | qr | pairing | linking | connected | reconnecting
 */
export function createConnection({ store, makeSocket, renderQr, log = () => {}, groupRefreshMs = 10000, pairCooldownMs = 15000, pairTimeoutMs = 150000, handshakeMs = 45000, replacedRetries = 0, replacedDelayMs = 15000, now = Date.now, observe = {} }) {
  const tell = (name, ...args) => {
    try {
      observe[name]?.(...args);
    } catch (err) {
      log(`${name} failed: ${err.message}`);
    }
  };
  let session = null;
  let status = "disconnected";
  let qr = null;
  let pairing = null; // { phone, code } while linking by phone number
  let pairTimer = null;
  let lastPairAt = -Infinity;
  let replaced = 0;
  let retryTimer = null;
  let saved = null; // linked account kept on disk while disconnected
  let message = null;
  let connectedAt = null;
  let groups = [];
  let groupsLoaded = false;
  let groupsError = null;
  let lastGroupFetch = 0;
  let groupTimer = null;
  let groupMap = {};
  let groupRetries = 0;
  let groupFetch = null; // { s, done, again, renames } while a fetch is running
  let chain = Promise.resolve();

  const serial = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };

  function clearPairing() {
    pairing = null;
    clearTimeout(pairTimer);
  }

  function reset(msg = null, keep = null) {
    saved = keep;
    status = "disconnected";
    qr = null;
    clearPairing();
    message = msg;
    connectedAt = null;
    groups = [];
    groupsLoaded = false;
    groupsError = null;
    lastGroupFetch = 0;
    groupMap = {};
    dropGroupFetch();
  }

  function dropGroupFetch() {
    clearTimeout(groupTimer);
    groupTimer = null;
    groupRetries = 0;
    groupFetch = null;
  }

  async function teardown({ wipe }) {
    const s = session;
    session = null;
    if (s) {
      if (wipe) s.auth.release();
      try {
        await s.sock.destroy();
      } catch (err) {
        log(`destroy failed: ${err.message}`);
      }
      s.auth.release();
    }
    if (wipe) store.wipe();
  }

  function publishGroups(map) {
    groupMap = map;
    groups = summarizeGroups(map);
    tell("groups", groups, map);
  }

  function fetchGroups(s, force = false) {
    if (session !== s || status !== "connected") return Promise.resolve();
    if (groupFetch) {
      if (force) groupFetch.again = true;
      return groupFetch.done;
    }
    if (!force && now() - lastGroupFetch < groupRefreshMs) return Promise.resolve();
    lastGroupFetch = now();
    clearTimeout(groupTimer);
    groupTimer = null;
    const run = { s, again: false, renames: [] };
    groupFetch = run;
    run.done = loadGroups(run);
    return run.done;
  }

  async function loadGroups(run) {
    const { s } = run;
    try {
      const map = await s.sock.groupFetchAllParticipating();
      if (session !== s || groupFetch !== run) return;
      groupFetch = null;
      groupsLoaded = true;
      groupsError = null;
      groupRetries = 0;
      publishGroups(renamed(map || {}, run.renames) || map || {});
      if (run.again) scheduleGroupFetch(s);
    } catch (err) {
      if (session !== s || groupFetch !== run) return;
      groupFetch = null;
      log(`group fetch failed: ${err.message}`);
      applyRenames(run.renames);
      const delay = GROUP_RETRY_MS[groupRetries];
      if (delay === undefined) {
        groupsError = "Could not load WhatsApp groups. Try refreshing.";
        return;
      }
      groupRetries += 1;
      groupsError = "Could not load WhatsApp groups. Retrying automatically.";
      scheduleGroupFetch(s, delay);
    }
  }

  function scheduleGroupFetch(s, delay = 3000) {
    clearTimeout(groupTimer);
    groupTimer = setTimeout(() => {
      groupTimer = null;
      fetchGroups(s, true);
    }, delay);
    groupTimer.unref?.();
  }

  /** While WhatsApp is refusing requests, membership changes wait for the retry schedule. */
  function onMembershipChange(s) {
    if (session !== s) return;
    if (!groupRetries) scheduleGroupFetch(s);
    else if (groupRetries >= GROUP_RETRY_MS.length && !groupTimer) scheduleGroupFetch(s, GROUP_RETRY_MS.at(-1));
  }

  /** A copy of `map` with the new names applied, or null when nothing changed. */
  function renamed(map, list) {
    let out = null;
    for (const u of list) {
      if (!u?.id || typeof u.subject !== "string" || !u.subject) continue;
      const src = out || map;
      const k = src[u.id]?.id === u.id ? u.id : Object.keys(src).find((key) => src[key]?.id === u.id);
      if (k === undefined || src[k].subject === u.subject) continue;
      out = { ...src, [k]: { ...src[k], subject: u.subject } };
    }
    return out;
  }

  /**
   * Baileys emits groups.update for every group it fetches, so fetching again here would loop
   * until WhatsApp rate-limits the account. Names are applied in place instead.
   */
  function applyRenames(list) {
    const next = groupsLoaded && list.length ? renamed(groupMap, list) : null;
    if (next) publishGroups(next);
  }

  function onGroupsUpdate(s, list) {
    if (session !== s || !Array.isArray(list)) return;
    if (groupFetch) groupFetch.renames.push(...list.filter((u) => u?.subject && !Array.isArray(u.participants)));
    else applyRenames(list);
  }

  function abandon(s, msg) {
    reset(msg);
    return serial(() => (session === s ? teardown({ wipe: true }) : null));
  }

  function armPairTimer(s, ms, msg) {
    clearTimeout(pairTimer);
    pairTimer = setTimeout(() => {
      if (session === s && pairing && !isLinked(s.auth.state.creds)) abandon(s, msg).catch((err) => log(err.message));
    }, ms);
    pairTimer.unref?.();
  }

  /** The phone submitted the code. Baileys only logs failures in this step, so bound the wait. */
  function onCodeEntered(s, node) {
    const child = Array.isArray(node?.content) ? node.content.find((c) => c.tag === "link_code_companion_reg") : null;
    if (child?.attrs?.stage !== "primary_hello" || session !== s || status !== "pairing") return;
    pairing.code = null;
    pairing.entered = true;
    status = "linking";
    armPairTimer(s, handshakeMs, PAIR_FAILED);
  }

  async function requestCode(s) {
    s.codeRequested = true;
    try {
      const code = await s.sock.requestPairingCode(pairing.phone);
      if (session !== s || !pairing || status !== "connecting") return;
      pairing.code = code;
      status = "pairing";
    } catch (err) {
      if (session !== s || status !== "connecting") return;
      log(`pairing code failed: ${err.message}`);
      await abandon(s, pairErrorMessage(err));
    }
  }

  async function onUpdate(s, u) {
    if (session !== s) return;
    if (u.qr && pairing) {
      // The first QR means WhatsApp is ready to accept a pairing request.
      if (!s.codeRequested) await requestCode(s);
    } else if (u.qr) {
      const image = await renderQr(u.qr);
      if (session !== s || status === "linking" || status === "connected") return;
      qr = image;
      status = "qr";
    }
    if (u.isNewLogin) {
      qr = null;
      clearPairing();
      status = "linking";
    }
    if (u.connection === "open") {
      status = "connected";
      qr = null;
      clearPairing();
      message = null;
      connectedAt = new Date(now()).toISOString();
      s.auth.saveCreds();
      log("connected");
      tell("link", "up");
      dropGroupFetch();
      fetchGroups(s, true);
    }
    if (u.connection === "close") {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      log(`closed (${code ?? "unknown"})`);
      qr = null;
      dropGroupFetch();
      const linked = isLinked(s.auth.state.creds);
      if (linked) {
        const local = u.lastDisconnect?.initiatedBy === "local" && code !== RESTART_REQUIRED;
        tell("link", "down", code === LOGGED_OUT ? "logged_out" : FATAL[code] || local ? "stopped" : "lost");
      }
      if (pairing && !linked) {
        const expired = /QR refs/.test(u.lastDisconnect?.error?.message || "");
        let msg = PAIR_FAILED;
        if (!pairing.entered && !pairing.code) msg = UNREACHABLE;
        else if (!pairing.entered && expired) msg = PAIR_EXPIRED;
        await abandon(s, msg);
      } else if (code === LOGGED_OUT) {
        reset(FATAL[code]);
        await serial(() => (session === s ? teardown({ wipe: true }) : null));
      } else if (FATAL[code]) {
        reset(FATAL[code], accountOf(s.auth.state.creds));
        await serial(() => (session === s ? teardown({ wipe: !linked }) : null));
        // During a deploy the outgoing server can briefly hold the same session.
        if (code === 440 && linked && replaced < replacedRetries) {
          replaced += 1;
          retryTimer = setTimeout(() => {
            if (status === "disconnected" && saved) start().catch((err) => log(err.message));
          }, replacedDelayMs);
          retryTimer.unref?.();
        }
      } else if (linked && code !== RESTART_REQUIRED && u.lastDisconnect?.initiatedBy === "local") {
        // Baileys does not reconnect after a local close.
        reset("The WhatsApp connection stopped. Connect again to retry.", accountOf(s.auth.state.creds));
        await serial(() => (session === s ? teardown({ wipe: false }) : null));
      } else if (linked) {
        clearPairing();
        status = code === RESTART_REQUIRED ? "linking" : "reconnecting";
      } else {
        reset(status === "qr" ? "The QR code expired. Connect again to get a new one." : UNREACHABLE);
        await serial(() => (session === s ? teardown({ wipe: true }) : null));
      }
    }
  }

  function open(auth) {
    const s = { auth, sock: null };
    try {
      s.sock = makeSocket(auth.state, { pairing: Boolean(pairing) });
    } catch (err) {
      auth.release();
      reset("Could not start the WhatsApp connection. Try again.", accountOf(auth.state.creds));
      throw err;
    }
    session = s;
    tell("socket", s.sock, auth.state.creds);
    s.sock.ev.on("creds.update", (update) => {
      try {
        Object.assign(auth.state.creds, update);
        auth.saveCreds();
      } catch (err) {
        log(`saving credentials failed: ${err.message}`);
      }
    });
    s.sock.ev.on("connection.update", (u) => {
      onUpdate(s, u).catch((err) => log(`update failed: ${err.message}`));
    });
    if (pairing) s.sock.ws?.on("CB:notification,type:link_code_companion_reg", (node) => onCodeEntered(s, node));
    s.sock.ev.on("groups.upsert", () => onMembershipChange(s));
    s.sock.ev.on("group-participants.update", () => onMembershipChange(s));
    s.sock.ev.on("groups.update", (list) => onGroupsUpdate(s, list));
    Promise.resolve()
      .then(() => s.sock.connect())
      .catch(() => {}); // failures are handled through connection.update
  }

  function snapshot() {
    const creds = session?.auth.state.creds;
    return {
      status,
      qr,
      pairingCode: pairing?.code || null,
      pairingPhone: pairing ? `+${pairing.phone}` : null,
      message,
      account: status === "disconnected" ? saved : accountOf(creds),
      connectedAt,
      groups,
      groupsLoaded,
      groupsError,
    };
  }

  function start() {
    return serial(async () => {
      if (session && pairing && !isLinked(session.auth.state.creds)) await teardown({ wipe: true });
      else if (session && status !== "disconnected") return snapshot();
      if (session) await teardown({ wipe: false });
      let auth = store.load();
      const linked = isLinked(auth.state.creds);
      if (!linked) {
        auth.release();
        store.wipe();
        auth = store.load();
      }
      reset();
      status = linked ? "reconnecting" : "connecting";
      open(auth);
      return snapshot();
    });
  }

  function pair(input) {
    return serial(async () => {
      const phone = normalizePhone(input);
      if (session && isLinked(session.auth.state.creds)) {
        throw fail(409, "A WhatsApp number is already linked. Disconnect it first.");
      }
      if (!session) {
        const stored = store.load();
        stored.release();
        saved = accountOf(stored.state.creds);
        if (saved) throw fail(409, "A WhatsApp number is already saved. Reconnect it or forget it first.");
      }
      const wait = pairCooldownMs - (now() - lastPairAt);
      if (wait > 0) throw fail(429, `Wait ${Math.ceil(wait / 1000)} seconds before requesting another code.`);
      await teardown({ wipe: true });
      reset();
      lastPairAt = now();
      status = "connecting";
      pairing = { phone, code: null };
      open(store.load());
      armPairTimer(session, pairTimeoutMs, PAIR_EXPIRED);
      return snapshot();
    });
  }

  return {
    snapshot,
    start,
    pair,
    async resume() {
      const auth = store.load();
      const linked = isLinked(auth.state.creds);
      auth.release();
      if (linked) await start();
    },
    /** Abandons an unfinished attempt. Never removes a link that has completed. */
    cancel() {
      return serial(async () => {
        if (session && status !== "disconnected" && !isLinked(session.auth.state.creds)) {
          await teardown({ wipe: true });
          reset();
        }
        return snapshot();
      });
    },
    logout() {
      return serial(async () => {
        let msg = saved ? FORGET_HINT : null;
        if (saved || (session && isLinked(session.auth.state.creds))) tell("link", "down", "manual");
        if (session && isLinked(session.auth.state.creds)) {
          const s = session;
          session = null; // ignore the close event logout causes
          s.auth.release();
          try {
            if (status !== "connected") throw new Error("offline");
            await s.sock.logout();
          } catch {
            msg = FORGET_HINT;
          }
          await s.sock.destroy().catch(() => {});
        }
        await teardown({ wipe: true });
        reset(msg);
        return snapshot();
      });
    },
    async refreshGroups() {
      if (session) {
        if (groupRetries >= GROUP_RETRY_MS.length && now() - lastGroupFetch >= groupRefreshMs) groupRetries = 0;
        await fetchGroups(session);
      }
      return snapshot();
    },
    stop() {
      return serial(async () => {
        clearTimeout(groupTimer);
        clearTimeout(pairTimer);
        clearTimeout(retryTimer);
        if (session && isLinked(session.auth.state.creds)) tell("link", "down", "restart");
        await teardown({ wipe: false });
      });
    },
  };
}
