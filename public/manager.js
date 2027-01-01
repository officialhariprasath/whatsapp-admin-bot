let managersCanEditGroups = false;
let managerPerms = {};
let managerGroupsData = [];
let managerTodaySessions = [];
let groupSlotDetailCode = null;
let groupPageView = "slots";
let billUploadTargetSessionId = null;
let agentsForEdit = [];
let chartByGroup = null;
let chartSeries = null;

function getAuthHeaders() {
  return {
    "Content-Type": "application/json",
    "x-auth-token": localStorage.getItem("authToken") || "",
  };
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getTodayIndiaIso() {
  if (typeof todayIndiaIso === "function") return todayIndiaIso();
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function showToast(message, type = "success") {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.className = "toast " + type + " show";
  setTimeout(() => toast.classList.remove("show"), 3000);
}

function logout() {
  localStorage.removeItem("authToken");
  localStorage.removeItem("userRole");
  localStorage.removeItem("managerId");
  localStorage.removeItem("username");
  window.location.href = "/login.html";
}

function toggleSidebar() {
  document.body.classList.toggle("mobile-sidebar-open");
}

function closeSidebar() {
  document.body.classList.remove("mobile-sidebar-open");
}

function refreshApp() {
  window.location.reload();
}

function setPageChrome(tabName) {
  const meta = {
    dashboard: { title: "Dashboard", greeting: "Review Excel and upload bills" },
    groups: { title: "My Groups", greeting: "Groups assigned to you" },
    sessions: { title: "Sessions", greeting: "History for your groups" },
    settings: { title: "Settings", greeting: "Account preferences" },
  }[tabName] || { title: "Dashboard", greeting: "" };
  document.getElementById("pageTitle").textContent = meta.title;
  const greeting = document.getElementById("pageGreeting");
  if (greeting) greeting.textContent = meta.greeting;
  document.title = `${meta.title} · BillMaster.AI`;
}

function hideAppSplash() {
  const splash = document.getElementById("appSplash");
  if (!splash) return;
  splash.classList.add("is-done");
  splash.setAttribute("aria-busy", "false");
  setTimeout(() => splash.remove(), 420);
}

function switchTab(tabName, el) {
  const slotsPage = document.getElementById("page-group-slots");
  if (slotsPage && !slotsPage.hidden) {
    if (!confirmLeaveGroupRates()) return;
    closeGroupSlotsPage({ skipChrome: true });
  }
  document.querySelectorAll("#mainTabsBundle .tab").forEach((t) => t.classList.remove("active"));
  document.querySelectorAll(".sidebar nav a").forEach((a) => a.classList.remove("active"));
  document.getElementById("tab-" + tabName)?.classList.add("active");
  if (el) el.classList.add("active");
  setPageChrome(tabName);
  closeSidebar();
  if (tabName === "groups") loadGroups();
  if (tabName === "sessions") loadSessions();
  if (tabName === "dashboard") loadDashboard();
}

function switchSettingsPanel(panel, btn) {
  document.querySelectorAll(".settings-panel").forEach((p) => p.classList.remove("active"));
  document.querySelectorAll(".settings-subnav-btn").forEach((b) => b.classList.remove("active"));
  document.getElementById("settings-panel-" + panel)?.classList.add("active");
  if (btn) btn.classList.add("active");
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { ...getAuthHeaders(), ...(options.headers || {}) },
  });
  if (res.status === 401) {
    logout();
    return null;
  }
  return res;
}

async function ensureManager() {
  if (!localStorage.getItem("authToken")) {
    window.location.href = "/login.html";
    return false;
  }
  const res = await api("/api/me");
  if (!res) return false;
  const me = await res.json();
  if (me.role !== "manager") {
    window.location.href = me.role === "agent" ? "/agent.html" : "/";
    return false;
  }
  applyManagerPermissions(me);
  return true;
}

async function refreshManagerPermissions() {
  const res = await api("/api/me");
  if (!res || !res.ok) return;
  applyManagerPermissions(await res.json());
}

function applyManagerPermissions(me) {
  managerPerms = me.permissions || {};
  const who = me.username || me.phone || "Manager";
  document.getElementById("managerWho").textContent = me.customRoleName ? `${who} · ${me.customRoleName}` : who;
  managersCanEditGroups = Boolean(managerPerms.edit_groups ?? me.managers_can_edit_groups);
  if (typeof setBillingPermissions === "function") setBillingPermissions("manager", managerPerms);
  if (managersCanEditGroups && !agentsForEdit.length) {
    api("/api/agents").then(async (r) => { if (r?.ok) { agentsForEdit = await r.json(); renderManagerGroups(); } }).catch(() => {});
  }
  const help = document.getElementById("managerPermsHelp");
  if (help) {
    const labels = {
      excel_download: "download Bot Excel & group reports",
      model_upload: "upload Model Excel",
      validate: "validate SIs",
      slot_results: "enter draw results",
      final_bill: "view Final Bills",
      validated_excel: "download Validated .xlsm",
      bill_upload: "upload manual bills",
      bill_view: "view manual bills",
      edit_groups: "edit times/agents",
      edit_group_rates: "edit rates & prizes",
    };
    const allowed = Object.keys(labels).filter((k) => managerPerms[k]).map((k) => labels[k]);
    help.textContent = allowed.length
      ? `On your assigned groups you can: ${allowed.join(", ")}. An admin can change this in Settings → Roles & permissions.`
      : "An admin has not enabled any billing actions for your role yet.";
  }
}

function destroyChart(ref) {
  if (ref) {
    try {
      ref.destroy();
    } catch {
      /* ignore */
    }
  }
  return null;
}

function chartColors() {
  const styles = getComputedStyle(document.documentElement);
  return {
    blue: styles.getPropertyValue("--accent").trim() || "#3B82F6",
    green: styles.getPropertyValue("--success").trim() || "#22C55E",
    orange: styles.getPropertyValue("--warning").trim() || "#F59E0B",
    muted: styles.getPropertyValue("--text-muted").trim() || "#94A3B8",
    text: styles.getPropertyValue("--text").trim() || "#0F172A",
  };
}

function renderCharts(analytics) {
  if (typeof Chart === "undefined") return;
  const colors = chartColors();
  const byGroup = analytics.byGroup || [];
  const series = analytics.series || [];
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const groupCanvas = document.getElementById("chartByGroup");
  if (groupCanvas) {
    chartByGroup = destroyChart(chartByGroup);
    chartByGroup = new Chart(groupCanvas, {
      type: "bar",
      data: {
        labels: byGroup.map((g) => g.code),
        datasets: [{ label: "Messages", data: byGroup.map((g) => g.messages), backgroundColor: colors.blue }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: reduceMotion ? false : { duration: 700 },
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: colors.text }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { color: colors.text } },
        },
      },
    });
  }

  const seriesCanvas = document.getElementById("chartSeries");
  if (seriesCanvas) {
    chartSeries = destroyChart(chartSeries);
    chartSeries = new Chart(seriesCanvas, {
      type: "line",
      data: {
        labels: series.map((d) => d.date),
        datasets: [
          {
            label: "Excel ready",
            data: series.map((d) => d.excel_ready),
            borderColor: colors.green,
            tension: 0.35,
          },
          {
            label: "Messages",
            data: series.map((d) => d.messages),
            borderColor: colors.blue,
            tension: 0.35,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: reduceMotion ? false : { duration: 700 },
        plugins: { legend: { position: "bottom", labels: { color: colors.text } } },
        scales: {
          x: { ticks: { color: colors.text }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { color: colors.text } },
        },
      },
    });
  }
}

async function loadSlotResultsStrip(targetId, dateStr) {
  const el = document.getElementById(targetId);
  if (!el || typeof renderSlotResultsBarHtml !== "function") return;
  const d = dateStr || getTodayIndiaIso();
  const res = await api(`/api/slot-results?date=${encodeURIComponent(d)}`);
  if (!res || !res.ok) return setResultsStrip(el, d, "");
  const data = await res.json();
  setResultsStrip(el, d, renderSlotResultsBarHtml(d, ["1PM", "3PM", "6PM", "8PM"], data.results || [], {
    canEdit: Boolean(managerPerms.slot_results),
  }));
}

async function loadDashboard() {
  const todayStr = getTodayIndiaIso();
  loadSlotResultsStrip("dashboardSlotResultsBar", todayStr);
  const [statsRes, analyticsRes] = await Promise.all([
    api("/api/dashboard/stats"),
    api("/api/dashboard/analytics?days=7"),
  ]);
  if (!statsRes) return;
  const stats = await statsRes.json();
  document.getElementById("statGroups").textContent = stats.totalGroups ?? 0;
  document.getElementById("statActive").textContent = stats.activeSessions ?? 0;
  document.getElementById("statEnded").textContent = stats.endedToday ?? 0;
  document.getElementById("statMessages").textContent = stats.totalMessagesToday ?? 0;
  if (analyticsRes?.ok) {
    const analytics = await analyticsRes.json();
    if (typeof renderSlotProgress === "function") renderSlotProgress(analytics);
    renderCharts(analytics);
  }
}

async function loadGroups() {
  const [groupsRes, sessionsRes] = await Promise.all([api("/api/groups"), api("/api/dashboard/sessions")]);
  if (!groupsRes) return;
  managerGroupsData = groupsRes.ok ? await groupsRes.json() : [];
  managerTodaySessions = sessionsRes?.ok ? await sessionsRes.json() : [];
  renderManagerGroups();
}

function agentNamesFor(ids) {
  const names = (ids || [])
    .map((id) => {
      const a = agentsForEdit.find((x) => x.id === Number(id));
      return a ? a.username || a.phone : null;
    })
    .filter(Boolean);
  return names.length ? escapeHtml(names.join(", ")) : `<span class="muted">None</span>`;
}

function todaySessionFor(code) {
  return managerTodaySessions.find((r) => r.group_code === code) || null;
}

/** Bot Excel, in-app billing and manual-bill actions for one session, filtered by the manager's permissions. */
function managerSessionActionsHtml(s, dateStr) {
  const sid = s.id ?? s.session_id;
  if (!sid) return "";
  const parts = [];
  if (managerPerms.excel_download && s.status === "excel_ready" && (s.has_excel || s.excel_path)) {
    parts.push(
      `<button type="button" class="btn btn-success btn-sm" onclick="event.stopPropagation();downloadExcel(${Number(sid)})" title="Download Bot Excel"><i class="fa-solid fa-download"></i> Bot Excel</button>`
    );
  } else if (s.status === "excel_ready") {
    parts.push(`<span class="badge badge-excel_ready">Excel ready</span>`);
  }
  if (typeof renderSessionBillingActionsHtml === "function") {
    parts.push(renderSessionBillingActionsHtml(s, { role: "manager", dateStr, perms: managerPerms }));
  }
  const isActive = ["started", "receiving", "idle"].includes(s.status);
  if (!isActive && managerPerms.bill_upload) {
    parts.push(
      `<button type="button" class="btn btn-secondary btn-sm" onclick="event.stopPropagation();triggerBillUpload(${Number(sid)})"><i class="fa-solid fa-upload"></i> ${s.has_bill ? "Replace" : "Upload"} bill</button>`
    );
  }
  if (s.has_bill && managerPerms.bill_view) {
    parts.push(
      `<button type="button" class="btn btn-secondary btn-sm" onclick="event.stopPropagation();openBillPreview(${Number(sid)})"><i class="fa-regular fa-image"></i> View bill</button>`
    );
  }
  return parts.filter(Boolean).join("");
}

function managerSessionAccordionHtml(g, variant) {
  const sess = todaySessionFor(g.code) || { status: "idle", other_sessions: [] };
  const today = getTodayIndiaIso();
  const others = Array.isArray(sess.other_sessions) ? sess.other_sessions : [];
  const status = sess.status || "idle";
  const statusLabel = String(status).replace(/_/g, " ");
  const primaryLine = sess.slot
    ? `${escapeHtml(sess.slot)} · ${escapeHtml(statusLabel)} · ${sess.message_count || 0} msgs`
    : "No session today";
  const panelId = `mgr-sess-${variant}-${String(g.code).replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const row = (s) => {
    const st = String(s.status || "idle").replace(/_/g, " ");
    return `<li class="session-accordion-item">
      <div class="session-accordion-item-main">
        <span class="badge badge-${escapeHtml(s.status || "idle")}">${escapeHtml(st)}</span>
        <strong>${escapeHtml(s.slot || "—")}</strong>
        <span class="muted">${s.message_count || 0} msgs · ${escapeHtml(s.owner_phone || "—")}</span>
      </div>
      <div class="actions">${managerSessionActionsHtml(s, today)}</div>
    </li>`;
  };
  const items = sess.session_id ? [sess, ...others] : others;
  return `<div class="session-accordion">
    <button type="button" class="session-accordion-trigger" aria-expanded="false" aria-controls="${panelId}" data-mgr-accordion>
      <span class="session-accordion-summary">
        <span class="badge badge-${escapeHtml(status)}">${escapeHtml(statusLabel)}</span>
        <span>${primaryLine}</span>
      </span>
      <span class="session-accordion-meta">
        ${others.length ? `<span class="chip">+${others.length} more</span>` : ""}
        <i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
      </span>
    </button>
    <div class="session-accordion-panel" id="${panelId}" hidden>
      ${
        items.length
          ? `<ul class="session-accordion-list">${items.map(row).join("")}</ul>`
          : `<p class="muted session-accordion-empty">No sessions today.</p>`
      }
    </div>
  </div>`;
}

function managerGroupButtons(g) {
  const code = escapeHtml(g.code);
  return managerPerms.excel_download
    ? `<button type="button" class="btn btn-success btn-sm" data-mgr-report="${code}" title="Download group report" aria-label="Download ${code} group report"><i class="fa-solid fa-chart-bar"></i> Report</button>`
    : "";
}

function managerViewAllowed(view) {
  return view === "slots" || (view === "rates" && Boolean(managerPerms.edit_group_rates)) || (view === "members" && managersCanEditGroups);
}

async function loadAgentsForEdit() {
  const r = await api("/api/agents").catch(() => null);
  if (r?.ok) agentsForEdit = await r.json();
}

function showGroupMembers(host, code) {
  mountGroupMembers(host, code, { kinds: ["agents"], onSaved: () => loadAgentsForEdit().then(loadGroups) });
}

function setManagerGroupView(view) {
  groupPageView = managerViewAllowed(view) ? view : "slots";
  showGroupView(groupPageView, groupSlotDetailCode);
}

function switchGroupView(view) {
  if (!groupSlotDetailCode || view === groupPageView || !confirmLeaveGroupRates()) return;
  setManagerGroupView(view);
}

function renderManagerGroupPageActions() {
  const canRates = Boolean(managerPerms.edit_group_rates);
  document.getElementById("groupPageActions").innerHTML = managersCanEditGroups
    ? `<button type="button" class="btn btn-secondary btn-sm" id="groupPageEdit" onclick="editCurrentGroup()" aria-label="Edit group" title="Edit group"><i class="fa-solid fa-pen"></i> Edit group</button>`
    : "";
  document.getElementById("groupPageTabs").hidden = !canRates && !managersCanEditGroups;
  document.querySelector('[data-group-view="rates"]').hidden = !canRates;
  document.querySelector('[data-group-view="members"]').hidden = !managersCanEditGroups;
  if (!managerViewAllowed(groupPageView)) setManagerGroupView("slots");
}

async function editCurrentGroup() {
  const code = groupSlotDetailCode;
  if (!code || !settleGroupMembers()) return;
  await loadGroups();
  const g = managerGroupsData.find((x) => x.code === code);
  if (!g || groupSlotDetailCode !== code) return showToast("Could not load this group.", "error");
  await openEditGroup(g.code, (g.times || []).join(","), (g.agent_ids || []).join(","));
}

function renderManagerGroups() {
  const wrap = document.getElementById("managerGroupsCards");
  const tbody = document.getElementById("managerGroupsTable");
  if (!wrap) return;
  const q = (document.getElementById("managerGroupSearch")?.value || "").trim().toLowerCase();
  const list = managerGroupsData.filter((g) => String(g.code || "").toLowerCase().includes(q));
  const countEl = document.getElementById("managerGroupsCount");
  if (countEl) countEl.textContent = String(managerGroupsData.length);
  if (!list.length) {
    const msg = managerGroupsData.length ? "No groups match your search." : "No groups assigned yet. Ask an admin.";
    wrap.innerHTML = `<div class="empty-state"><p>${msg}</p></div>`;
    if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="empty">${msg}</td></tr>`;
    return;
  }
  if (tbody) {
    tbody.innerHTML = list
      .map((g) => {
        const code = escapeHtml(g.code);
        return `<tr>
          <td><button type="button" class="btn btn-link dashboard-group-open" data-mgr-open="${code}"><strong>${code}</strong></button></td>
          <td>${escapeHtml((g.times || []).join(", ") || "—")}</td>
          <td>${agentNamesFor(g.agent_ids)}</td>
          <td class="groups-today-cell">${managerSessionAccordionHtml(g, "t")}</td>
          <td class="actions">${managerGroupButtons(g) || "—"}</td>
        </tr>`;
      })
      .join("");
  }
  wrap.innerHTML = list
    .map((g) => {
      const code = escapeHtml(g.code);
      return `<article class="entity-card entity-card--group" data-mgr-open="${code}" role="button" tabindex="0">
        <div class="entity-card-top"><h3>${code}</h3></div>
        <p class="entity-card-times"><i class="fa-solid fa-clock"></i> ${escapeHtml((g.times || []).join(", ") || "—")}</p>
        <p class="entity-card-agents muted">Agents: ${agentNamesFor(g.agent_ids)}</p>
        ${managerSessionAccordionHtml(g, "c")}
        ${managerPerms.excel_download ? `<div class="entity-card-actions">${managerGroupButtons(g)}</div>` : ""}
      </article>`;
    })
    .join("");
  bindManagerGroupsDelegation(wrap);
  if (tbody) bindManagerGroupsDelegation(tbody);
}

function bindManagerGroupsDelegation(root) {
  if (root._mgrDelegated) return;
  root._mgrDelegated = true;
  root.addEventListener("click", (e) => {
    if (e.target.closest("[data-bill-action]")) return;
    const acc = e.target.closest("[data-mgr-accordion]");
    if (acc) {
      e.stopPropagation();
      const panel = document.getElementById(acc.getAttribute("aria-controls") || "");
      const open = acc.getAttribute("aria-expanded") !== "true";
      acc.setAttribute("aria-expanded", String(open));
      acc.classList.toggle("is-open", open);
      if (panel) panel.hidden = !open;
      return;
    }
    if (e.target.closest(".session-accordion-panel")) return;
    const reportEl = e.target.closest("[data-mgr-report]");
    if (reportEl) {
      e.stopPropagation();
      downloadGroupReport(reportEl.getAttribute("data-mgr-report") || "");
      return;
    }
    const openEl = e.target.closest("[data-mgr-open]");
    if (openEl) {
      e.stopPropagation();
      openGroupSlots(openEl.getAttribute("data-mgr-open") || "");
    }
  });
  root.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.matches?.("article[data-mgr-open]") ? e.target : null;
    if (!card) return;
    e.preventDefault();
    openGroupSlots(card.getAttribute("data-mgr-open") || "");
  });
}

function downloadGroupReport(code) {
  if (!code) return;
  const token = localStorage.getItem("authToken") || "";
  window.open(`/api/report/group/${encodeURIComponent(code)}?token=${encodeURIComponent(token)}`, "_blank");
}

async function loadSessions() {
  const date = document.getElementById("sessionDate").value;
  loadSlotResultsStrip("sessionsSlotResultsBar", date);
  const res = await api(`/api/sessions/raw?date=${encodeURIComponent(date)}`);
  if (!res) return;
  const rows = await res.json();
  const tbody = document.getElementById("sessionsTable");
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty">No sessions for this date.</td></tr>';
    return;
  }
  tbody.innerHTML = rows
    .map((s) => {
      const actions = managerSessionActionsHtml(s, date);
      return `<tr>
        <td>${s.id}</td>
        <td>${escapeHtml(s.group_code)}</td>
        <td>${escapeHtml(s.slot)}</td>
        <td>${escapeHtml(s.status)}</td>
        <td>${escapeHtml(s.message_count || 0)}</td>
        <td><div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">${actions || "—"}</div></td>
      </tr>`;
    })
    .join("");
}

function downloadExcel(sessionId) {
  const token = localStorage.getItem("authToken") || "";
  window.open(`/api/download/${sessionId}?token=${encodeURIComponent(token)}`, "_blank");
}

function billViewUrl(id) {
  const token = localStorage.getItem("authToken") || "";
  return `/api/sessions/${id}/bill/view?token=${encodeURIComponent(token)}`;
}

function formatSessionDateTime(v) {
  if (!v) return "—";
  try {
    return new Date(v).toLocaleString();
  } catch {
    return String(v);
  }
}

function openGroupSlots(code) {
  setGroupSummary("");
  groupSlotDetailCode = String(code).toUpperCase();
  document.getElementById("mainTabsBundle").hidden = true;
  const page = document.getElementById("page-group-slots");
  page.hidden = false;
  const dateInput = document.getElementById("groupSlotPageDate");
  if (dateInput && !dateInput.value) dateInput.value = getTodayIndiaIso();
  setPageChrome("groups");
  document.title = `${groupSlotDetailCode} · BillMaster.AI`;
  document.getElementById("groupSlotPageTitle").textContent = groupSlotDetailCode;
  setManagerGroupView("slots");
  renderManagerGroupPageActions();
  reloadGroupSlotsPage();
}

function closeGroupSlotsPage(opts = {}) {
  if (!opts.skipChrome && !confirmLeaveGroupRates()) return;
  unmountGroupRates();
  unmountGroupMembers();
  groupPageView = "slots";
  groupSlotDetailCode = null;
  document.getElementById("page-group-slots").hidden = true;
  document.getElementById("mainTabsBundle").hidden = false;
  if (!opts.skipChrome) setPageChrome("groups");
}

async function reloadGroupSlotsPage() {
  if (!groupSlotDetailCode) return;
  const requested = groupSlotDetailCode;
  const latest = beginGroupSlotsLoad(requested);
  const date = document.getElementById("groupSlotPageDate")?.value || "";
  const cards = document.getElementById("groupSlotCards");
  cards.innerHTML = `<p class="empty" style="grid-column:1/-1;text-align:center;padding:24px;">Loading…</p>`;
  const res = await api(
    `/api/dashboard/groups/${encodeURIComponent(groupSlotDetailCode)}/slot-detail?date=${encodeURIComponent(date)}`
  );
  if (requested !== groupSlotDetailCode || !latest()) return;
  if (!res || !res.ok) {
    groupSlotsLoadFailed();
    cards.innerHTML = `<p class="empty" style="grid-column:1/-1;text-align:center;padding:24px;">Failed to load.</p>`;
    return;
  }
  const data = await res.json();
  if (requested !== groupSlotDetailCode || !latest()) return;
  document.getElementById("groupSlotPageTitle").textContent = data.code;
  loadSlotResultsStrip("groupSlotsResultsBar", data.date);
  renderGroupSlotCards(data);
}

function renderGroupSlotCards(data) {
  const cards = document.getElementById("groupSlotCards");
  const slots = data.slots || [];
  setGroupSummary(groupSlotsSummary(slots));
  if (typeof renderDailyBillButtonHtml === "function") {
    setDailyBillButton(renderDailyBillButtonHtml(data.code, data.date, slots.map((s) => s.session), { role: "manager", perms: managerPerms, counts: data.dailyBill }));
  }
  if (!slots.length) {
    cards.innerHTML = `<p class="empty" style="grid-column:1/-1;text-align:center;padding:24px;">No time slots configured.</p>`;
    return;
  }
  cards.innerHTML = slots
    .map(({ slot, session }) => {
      const slotEsc = escapeHtml(slot);
      if (!session) {
        return idleSlotCardHtml(slot);
      }
      const statusLabel = escapeHtml(String(session.status).replace(/_/g, " "));
      const excelBtn =
        session.status === "excel_ready" && session.has_excel && managerPerms.excel_download
          ? `<button type="button" class="btn btn-success btn-sm" onclick="downloadExcel(${session.id})"><i class="fa-solid fa-download"></i> Bot Excel</button>`
          : "";
      const inAppBilling =
        typeof renderSessionBillingActionsHtml === "function"
          ? renderSessionBillingActionsHtml({ ...session, slot }, { role: "manager", dateStr: data.date, perms: managerPerms })
          : "";
      const isActive = ["started", "receiving", "idle"].includes(session.status);
      const canUpload = managerPerms.bill_upload && !isActive;
      let billBlock = "";
      if (session.has_bill && (managerPerms.bill_view || managerPerms.bill_upload)) {
        const vUrl = billViewUrl(session.id);
        billBlock = `
        <div class="slot-bill-block">
          <p class="slot-bill-label"><strong>Manual bill image</strong></p>
          ${
            managerPerms.bill_view
              ? `<div class="slot-bill-thumb-wrap">
            <img src="${vUrl}" alt="Manual bill for ${slotEsc}" class="slot-bill-thumb" loading="lazy" onclick="openBillPreview(${session.id})" />
          </div>`
              : ""
          }
          <div class="slot-card-actions slot-bill-actions">
            ${
              managerPerms.bill_view
                ? `<button type="button" class="btn btn-secondary btn-sm" onclick="openBillPreview(${session.id})"><i class="fa-solid fa-eye"></i> View</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="downloadSessionBill(${session.id})"><i class="fa-solid fa-download"></i> Download</button>`
                : ""
            }
            ${
              canUpload
                ? `<button type="button" class="btn btn-secondary btn-sm" onclick="triggerBillUpload(${session.id})"><i class="fa-solid fa-rotate"></i> Replace</button>
            <button type="button" class="btn btn-danger btn-sm" onclick="removeSessionBill(${session.id})"><i class="fa-solid fa-trash"></i> Remove</button>`
                : ""
            }
          </div>
        </div>`;
      } else if (canUpload) {
        billBlock = `
        <div class="slot-bill-block">
          <p class="slot-bill-label"><strong>Manual bill image</strong> <span class="muted small">(optional)</span></p>
          <div class="slot-card-actions slot-bill-actions">
            <button type="button" class="btn btn-secondary btn-sm" onclick="triggerBillUpload(${session.id})"><i class="fa-solid fa-upload"></i> Upload manual bill</button>
          </div>
        </div>`;
      }
      return `<article class="slot-card">
        <h4><span>${slotEsc}</span><span class="badge badge-${session.status}">${statusLabel}</span></h4>
        ${slotMetaHtml(session, data.date)}
        ${excelBtn || inAppBilling ? `<div class="slot-card-actions">${excelBtn}${inAppBilling}</div>` : ""}
        ${billBlock}
      </article>`;
    })
    .join("");
  promotePrimarySlotActions(cards);
}

function triggerBillUpload(sessionId) {
  billUploadTargetSessionId = sessionId;
  document.getElementById("billImageUploadInput")?.click();
}

async function removeSessionBill(sessionId) {
  if (!confirm("Remove this bill image?")) return;
  const res = await api(`/api/sessions/${sessionId}/bill`, { method: "DELETE" });
  if (!res) return;
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    return showToast(data.error || "Failed to remove bill", "error");
  }
  showToast("Bill removed");
  refreshVisibleView();
}

function openBillPreview(sessionId) {
  const img = document.getElementById("billPreviewImg");
  const modal = document.getElementById("billPreviewModal");
  if (!img || !modal) return;
  img.src = billViewUrl(sessionId);
  modal.classList.add("show");
  modal.setAttribute("aria-hidden", "false");
}

function closeBillPreview() {
  const modal = document.getElementById("billPreviewModal");
  const img = document.getElementById("billPreviewImg");
  if (modal) {
    modal.classList.remove("show");
    modal.setAttribute("aria-hidden", "true");
  }
  if (img) img.removeAttribute("src");
}

function downloadSessionBill(sessionId) {
  const token = localStorage.getItem("authToken") || "";
  window.open(`/api/sessions/${sessionId}/bill/file?token=${encodeURIComponent(token)}`, "_blank");
}

async function openEditGroup(code, timesCsv, agentCsv) {
  if (!managersCanEditGroups) return;
  await loadAgentsForEdit();
  const times = timesCsv ? timesCsv.split(",") : [];
  const selected = agentCsv ? agentCsv.split(",").filter(Boolean).map(Number) : [];
  document.getElementById("editOldCode").value = code;
  document.getElementById("editCode").value = code;
  document.querySelectorAll("#editCheckboxes input[type=checkbox]").forEach((cb) => {
    cb.checked = times.includes(cb.value);
  });
  const wrap = document.getElementById("editGroupAgentCheckboxes");
  if (!agentsForEdit.length) {
    wrap._picker = null;
    wrap.innerHTML = `<small style="color:var(--text-muted);">Agent list unavailable (admin assigns agents).</small>`;
  } else {
    mountAssignPicker(wrap, { items: agentsForEdit.map((x) => personItem(x)), selected, noun: "agent", compact: true });
  }
  document.getElementById("editModal").classList.add("show");
}

function closeEditModal() {
  document.getElementById("editModal")?.classList.remove("show");
}

async function saveManagerEditGroup() {
  const code = document.getElementById("editOldCode").value;
  const times = [...document.querySelectorAll("#editCheckboxes input[type=checkbox]:checked")].map(
    (x) => x.value
  );
  const agents = getAssignPicker("editGroupAgentCheckboxes");
  if (!times.length) return showToast("Select at least one time slot", "error");
  const res = await api(`/api/groups/${encodeURIComponent(code)}`, {
    method: "PUT",
    body: JSON.stringify({ newCode: code, times, members: agents.changes() ? { agents: agents.diff() } : undefined }),
  });
  if (!res) return;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return showToast(data.error || "Failed to update", "error");
  showToast("Group updated");
  closeEditModal();
  await Promise.all([loadGroups(), reloadGroupSlotsPage(), refreshGroupMembers()]);
}

async function changeManagerPassword() {
  const currentPassword = document.getElementById("managerCurrentPassword").value;
  const newPassword = document.getElementById("managerNewPassword").value;
  const confirmPassword = document.getElementById("managerConfirmPassword").value;
  if (!currentPassword || !newPassword || !confirmPassword) {
    return showToast("Please fill all password fields", "error");
  }
  if (newPassword !== confirmPassword) return showToast("Passwords do not match", "error");
  const res = await api("/api/manager/change-password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  if (!res) return;
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to change password", "error");
  localStorage.setItem("authToken", data.token);
  showToast("Password changed");
}

function isTabActive(name) {
  return Boolean(document.getElementById("tab-" + name)?.classList.contains("active"));
}

/** Live update: reload only what is on screen right now. */
async function refreshVisibleView() {
  await refreshManagerPermissions();
  const slotsPage = document.getElementById("page-group-slots");
  if (groupSlotDetailCode && slotsPage && !slotsPage.hidden) {
    renderManagerGroupPageActions();
    await Promise.all([reloadGroupSlotsPage(), groupPageView === "members" && refreshGroupMembers()]);
    return;
  }
  const jobs = [];
  if (isTabActive("dashboard")) jobs.push(loadDashboard());
  if (isTabActive("groups")) jobs.push(loadGroups());
  if (isTabActive("sessions")) jobs.push(loadSessions());
  await Promise.all(jobs);
}

connectLiveUpdates(() => {
  if (typeof refreshCreditAlerts === "function") refreshCreditAlerts();
  return refreshVisibleView();
});

document.addEventListener("DOMContentLoaded", async () => {
  const ok = await ensureManager();
  if (!ok) return;
  if (typeof startCreditAlerts === "function") startCreditAlerts({ staff: true });
  if (typeof bindBillingActionDelegation === "function") {
    bindBillingActionDelegation({
      showToast,
      onRefresh: refreshVisibleView,
      onLegacyBillView: openBillPreview,
      onLegacyBillDownload: downloadSessionBill,
    });
  }
  const today = getTodayIndiaIso();
  document.getElementById("sessionDate").value = today;
  setPageChrome("dashboard");

  document.getElementById("slotProgress")?.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-open-group]");
    if (chip) openGroupSlots(chip.getAttribute("data-open-group"));
  });

  const billInput = document.getElementById("billImageUploadInput");
  if (billInput) {
    billInput.addEventListener("change", async (e) => {
      const input = e.target;
      const sid = billUploadTargetSessionId;
      billUploadTargetSessionId = null;
      const file = input.files?.[0];
      input.value = "";
      if (!file || !sid) return;
      const fd = new FormData();
      fd.append("bill", file);
      const res = await fetch(`/api/sessions/${sid}/bill`, {
        method: "POST",
        headers: { "x-auth-token": localStorage.getItem("authToken") || "" },
        body: fd,
      });
      if (res.status === 401) return logout();
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        return showToast(data.error || "Upload failed", "error");
      }
      showToast("Bill uploaded");
      refreshVisibleView();
    });
  }

  const agentsRes = await api("/api/agents");
  if (agentsRes?.ok) agentsForEdit = await agentsRes.json();

  await loadDashboard();
  await loadGroups();
  await loadSessions();
  hideAppSplash();
});
