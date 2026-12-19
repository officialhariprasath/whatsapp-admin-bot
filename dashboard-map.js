/** Active WhatsApp session statuses (running). */
const ACTIVE_STATUSES = new Set(["started", "receiving"]);

function isActiveStatus(status) {
  return ACTIVE_STATUSES.has(status);
}

/**
 * Prefer a running session; otherwise the most recently created.
 * @param {Array<{id:number,status:string,created_at?:string|Date}>} sessions
 */
function pickPrimarySession(sessions) {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;
  const byNewest = (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0);
  const active = sessions.filter((s) => isActiveStatus(s.status));
  if (active.length) return [...active].sort(byNewest)[0];
  return [...sessions].sort(byNewest)[0];
}

function sessionFields(session) {
  if (!session) {
    return {
      status: "idle",
      session_id: null,
      slot: null,
      message_count: 0,
      excel_path: null,
      owner_phone: null,
      created_at: null,
      ended_at: null,
    };
  }
  return {
    status: session.status,
    session_id: session.id,
    slot: session.slot,
    message_count: session.message_count || 0,
    excel_path: session.excel_path || null,
    owner_phone: session.owner_phone || null,
    created_at: session.created_at || null,
    ended_at: session.ended_at || null,
  };
}

/**
 * One dashboard row per group: primary (active preferred) + other_sessions for UI dropdown.
 */
function buildDashboardGroupRow(group, sessionsForGroup) {
  const list = Array.isArray(sessionsForGroup) ? sessionsForGroup : [];
  const primary = pickPrimarySession(list);
  const other_sessions = list
    .filter((s) => !primary || s.id !== primary.id)
    .sort((a, b) => String(a.slot || "").localeCompare(String(b.slot || "")))
    .map(sessionFields);

  return {
    group_code: group.code,
    times: group.times,
    agent_ids: group.agent_ids || [],
    ...sessionFields(primary),
    other_sessions,
  };
}

/**
 * Master report: one Excel row per session; idle groups still get one idle row.
 */
function flattenMasterReportRows(groups, sessionMap) {
  const rows = [];
  for (const g of groups) {
    const groupSessions = sessionMap[g.code] || [];
    if (!groupSessions.length) {
      rows.push({
        group_code: g.code,
        times: g.times,
        session: null,
      });
      continue;
    }
    for (const s of groupSessions) {
      rows.push({
        group_code: g.code,
        times: g.times,
        session: s,
      });
    }
  }
  return rows;
}

/** "1PM" -> 13, "12AM" -> 0; null when unparseable. */
function slotHour(slot) {
  const m = /^\s*(\d{1,2})\s*(AM|PM)\s*$/i.exec(String(slot || ""));
  if (!m) return null;
  const h = Number(m[1]) % 12;
  return m[2].toUpperCase() === "PM" ? h + 12 : h;
}

/**
 * Per-slot progress for today: which scheduled groups are done, live, or still pending.
 * @param {Array<{code:string,times?:string[]}>} groups
 * @param {Array<{group_code:string,slot:string,status:string,message_count?:number}>} sessions
 * @param {{nowHour:number, nowMinute?:number}} opts current time in the business time zone
 */
const DONE_STATUSES = new Set(["ended", "excel_ready"]);
const OVERDUE_GRACE_MINUTES = 15;

function buildSlotProgress(groups, sessions, { nowHour, nowMinute = 0 } = {}) {
  const nowMinutes = Number(nowHour) * 60 + (Number(nowMinute) || 0);
  const bySlot = new Map();
  for (const g of groups || []) {
    for (const slot of Array.isArray(g.times) ? g.times : []) {
      if (!bySlot.has(slot)) bySlot.set(slot, []);
      bySlot.get(slot).push(g.code);
    }
  }
  const sessionKey = (code, slot) => `${code}\u0000${slot}`;
  const latest = new Map();
  for (const s of sessions || []) {
    const key = sessionKey(s.group_code, s.slot);
    const prev = latest.get(key);
    if (!prev || isActiveStatus(s.status) || (!isActiveStatus(prev.status) && s.id > prev.id)) {
      latest.set(key, s);
    }
  }

  return [...bySlot.entries()]
    .sort((a, b) => (slotHour(a[0]) ?? 99) - (slotHour(b[0]) ?? 99))
    .map(([slot, codes]) => {
      const liveCodes = [];
      const doneCodes = [];
      const pendingCodes = [];
      let messages = 0;
      for (const code of [...codes].sort()) {
        const s = latest.get(sessionKey(code, slot));
        if (s) messages += Number(s.message_count) || 0;
        if (s && isActiveStatus(s.status)) liveCodes.push(code);
        else if (s && DONE_STATUSES.has(s.status)) doneCodes.push(code);
        else pendingCodes.push(code);
      }
      const hour = slotHour(slot);
      return {
        slot,
        hour,
        scheduled: codes.length,
        live: liveCodes.length,
        done: doneCodes.length,
        pending: pendingCodes.length,
        overdue: pendingCodes.length > 0 && hour != null && nowMinutes >= hour * 60 + OVERDUE_GRACE_MINUTES,
        liveCodes,
        pendingCodes,
        messages,
      };
    });
}

module.exports = {
  slotHour,
  buildSlotProgress,
  ACTIVE_STATUSES,
  isActiveStatus,
  pickPrimarySession,
  sessionFields,
  buildDashboardGroupRow,
  flattenMasterReportRows,
};
