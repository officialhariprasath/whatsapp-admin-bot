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

module.exports = {
  ACTIVE_STATUSES,
  isActiveStatus,
  pickPrimarySession,
  sessionFields,
  buildDashboardGroupRow,
  flattenMasterReportRows,
};
