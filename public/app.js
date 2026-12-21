let dashboardData = [];
let allGroupsData = [];
let agentsData = [];
let managersData = [];
let currentSearch = "";
let deferredInstallPrompt = null;
let pwaUpdatePending = false;
let pwaUpdateDismissed = false;
let lastUserActivityAt = Date.now();
let userRole = localStorage.getItem("userRole") || "";
/** When set, group time-slots subpage is open for this group code. */
let groupSlotDetailCode = null;
let billUploadTargetSessionId = null;
let selectedAgentId = null;
let selectedManagerId = null;
let currentTab = "dashboard";
let dashboardSearch = "";
let chartByGroup = null;
let chartSeries = null;
let isImpersonating = false;

const PAGE_META = {
  dashboard: { title: "Dashboard", greeting: "Overall analytics for today" },
  mygroups: { title: "My groups", greeting: "Groups assigned to you" },
  groups: { title: "Groups", greeting: "Open a group for time slots and sessions" },
  agents: { title: "Agents", greeting: "Open an agent for assignments and stats" },
  managers: { title: "Managers", greeting: "Open a manager for assignments and stats" },
  sessions: { title: "Session History", greeting: "History and master reports" },
  klreport: { title: "Overall KL Report", greeting: "Cross-group & slot-wise P&L summary" },
  settings: { title: "Settings", greeting: "Account and app preferences" },
};

function canDownloadExcel() {
  return userRole === "admin" || userRole === "manager";
}

function canUploadBill() {
  return userRole === "admin" || userRole === "manager";
}

function setPageChrome(tabName, overrides = {}) {
  currentTab = tabName || currentTab || "dashboard";
  const meta = PAGE_META[currentTab] || PAGE_META.dashboard;
  const title = overrides.title || meta.title;
  const greeting = overrides.greeting != null ? overrides.greeting : meta.greeting;
  const titleEl = document.getElementById("pageTitle");
  const greetingEl = document.getElementById("pageGreeting");
  if (titleEl) titleEl.textContent = title;
  if (greetingEl) greetingEl.textContent = greeting;
  document.title = `${title} · BillMaster.AI`;
}

function restoreActiveTabChrome() {
  const active = document.querySelector("#mainTabsBundle .tab.active");
  const id = active?.id?.replace(/^tab-/, "") || currentTab || "dashboard";
  setPageChrome(id);
}

function goToTab(tabName) {
  const link = document.querySelector(`.sidebar nav a[data-tab="${tabName}"]`);
  if (link) switchTab(tabName, link);
  else switchTab(tabName, document.getElementById("navDashboard"));
}

function hideAppSplash() {
  const splash = document.getElementById("appSplash");
  if (!splash) return;
  splash.classList.add("is-done");
  splash.setAttribute("aria-busy", "false");
  setTimeout(() => splash.remove(), 420);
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

function getAuthHeaders() {
  return {
    "Content-Type": "application/json",
    "x-auth-token": localStorage.getItem("authToken") || "",
  };
}

function checkAuth() {
  if (!localStorage.getItem("authToken")) window.location.href = "/login.html";
}

function clearTenantSession() {
  localStorage.removeItem("authToken");
  localStorage.removeItem("userRole");
  localStorage.removeItem("agentId");
  localStorage.removeItem("managerId");
  localStorage.removeItem("username");
  localStorage.removeItem("impersonatingOrg");
}

function logout() {
  if (localStorage.getItem("impersonatingOrg")) {
    clearTenantSession();
    window.location.href = "/superadmin";
    return;
  }
  clearTenantSession();
  window.location.href = "/login.html";
}

async function exitImpersonation() {
  await fetch("/api/impersonation/exit", { method: "POST", headers: getAuthHeaders() }).catch(() => {});
  clearTenantSession();
  window.location.href = "/superadmin";
}

function renderImpersonationBanner(orgName) {
  if (document.getElementById("impersonationBanner")) return;
  const bar = document.createElement("div");
  bar.id = "impersonationBanner";
  bar.className = "impersonation-banner";
  bar.setAttribute("role", "status");
  const label = document.createElement("span");
  label.innerHTML = '<i class="fa-solid fa-eye"></i> Viewing ';
  const strong = document.createElement("strong");
  strong.textContent = orgName || "organization";
  label.appendChild(strong);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-sm";
  btn.innerHTML = '<i class="fa-solid fa-arrow-left"></i> Exit to Super Admin';
  btn.addEventListener("click", exitImpersonation);
  bar.append(label, btn);
  document.body.prepend(bar);
}

function showToast(message, type = "success") {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.className = "toast " + type + " show";
  setTimeout(() => toast.classList.remove("show"), 3000);
}

function toggleSidebar() {
  document.body.classList.toggle("mobile-sidebar-open");
}

function closeSidebar() {
  document.body.classList.remove("mobile-sidebar-open");
}

function applyRoleUI() {
  const isAdmin = userRole === "admin";
  document.querySelectorAll(".js-admin-only").forEach((el) => {
    el.style.display = isAdmin ? "" : "none";
  });
  document.querySelectorAll(".js-agent-only").forEach((el) => {
    el.style.display = isAdmin ? "none" : "";
  });
}

function switchTab(tabName, el) {
  const slotsPage = document.getElementById("page-group-slots");
  if (slotsPage && !slotsPage.hidden) {
    history.replaceState({}, "", "/");
    hideGroupSlotsUI({ skipHistory: true });
  }
  document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
  document.querySelectorAll(".sidebar nav a").forEach((a) => a.classList.remove("active"));
  const tabEl = document.getElementById("tab-" + tabName);
  if (tabEl) tabEl.classList.add("active");
  if (el) el.classList.add("active");
  else {
    document.querySelector(`.sidebar nav a[data-tab="${tabName}"]`)?.classList.add("active");
  }
  if (tabName === "mygroups" && userRole === "agent") loadMyGroups();
  if (tabName === "groups" && userRole === "admin") loadGroupsPage();
  if (tabName === "agents" && userRole === "admin") loadAgentsPage();
  if (tabName === "managers" && userRole === "admin") loadManagersPage();
  if (tabName === "klreport" && userRole === "admin") loadKlReportPage();
  if (tabName === "settings") loadPermissionsSettings();
  if (tabName === "dashboard") loadDashboard();
  setPageChrome(tabName);
  closeSidebar();
}

function switchSettingsPanel(panel, btn) {
  document.querySelectorAll(".settings-panel").forEach((p) => p.classList.remove("active"));
  document.querySelectorAll(".settings-subnav-btn").forEach((b) => b.classList.remove("active"));
  const el = document.getElementById("settings-panel-" + panel);
  if (el) el.classList.add("active");
  if (btn) btn.classList.add("active");
  if (panel === "roles") loadPermissionsSettings();
  if (panel === "rates" && userRole === "admin") loadRatesSettings();
  if (panel === "plan") loadPlanUsage();
}

async function warnIfNearPlanLimit() {
  try {
    const res = await fetch("/api/org/plan", { headers: getAuthHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    if (data.over_limit) showToast("Monthly message limit exceeded. See Settings → Plan & usage.", "error");
    else if (data.near_limit) showToast("Over 80% of this month’s messages used.", "error");
  } catch {}
}

async function loadPlanUsage() {
  const body = document.getElementById("planUsageBody");
  if (!body || userRole !== "admin") return;
  const res = await fetch("/api/org/plan", { headers: getAuthHeaders() });
  if (!res.ok) {
    body.innerHTML = '<p class="empty">Could not load plan details.</p>';
    return;
  }
  const data = await res.json();
  const fmt = (n) => Number(n || 0).toLocaleString("en-IN");
  const plan = data.plan;
  const used = data.usage.messages_month;
  const limit = plan?.message_limit ?? null;
  const pct = limit ? Math.min(100, Math.round((used / Math.max(limit, 1)) * 100)) : 0;
  const level = data.over_limit ? "over" : data.near_limit ? "near" : "ok";
  let price = "";
  if (plan) {
    try {
      price = new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: plan.currency || "INR",
        maximumFractionDigits: 0,
      }).format(plan.price_monthly);
    } catch {
      price = `${plan.currency} ${plan.price_monthly}`;
    }
  }
  body.innerHTML = `
    <div class="plan-summary">
      <div class="plan-summary-head">
        <h4>${plan ? escapeHtml(plan.name) : "No plan assigned"}</h4>
        <span class="page-greeting">${plan ? `${price} / month` : "Unlimited usage"}</span>
      </div>
      <p>Messages this month: <strong>${fmt(used)}</strong>${limit != null ? ` of ${fmt(limit)}` : ""}</p>
      ${
        limit != null
          ? `<div class="sa-usage sa-usage--${level}"><span class="sa-usage-bar"><span style="width:${pct}%"></span></span><span class="sa-usage-pct">${pct}%</span></div>`
          : ""
      }
      ${
        data.over_limit
          ? '<p class="plan-warning is-over">You are over this month’s message limit. Contact support to upgrade.</p>'
          : data.near_limit
            ? '<p class="plan-warning">You have used over 80% of this month’s messages.</p>'
            : ""
      }
      <p class="agents-settings-help">Groups: ${fmt(data.usage.groups)}${plan?.max_groups != null ? ` of ${fmt(plan.max_groups)}` : ""} · Agents: ${fmt(data.usage.agents)}${plan?.max_agents != null ? ` of ${fmt(plan.max_agents)}` : ""} · Managers: ${fmt(data.usage.managers)}</p>
    </div>`;
}

function refreshApp() {
  window.location.reload();
}

function setupInstallPrompt() {
  const btn = document.getElementById("installAppBtn");
  const hint = document.getElementById("installHint");
  if (!btn) return;

  const standalone = window.matchMedia("(display-mode: standalone)").matches;
  if (standalone) {
    btn.disabled = true;
    btn.classList.add("btn-secondary");
    btn.classList.remove("btn-success");
    btn.innerHTML = '<i class="fa-solid fa-check"></i> Installed';
    if (hint) hint.textContent = "You are already running the installed app.";
    return;
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (hint) hint.textContent = "Install is available—tap Install App or use browser menu.";
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    showToast("App installed successfully!");
    btn.disabled = true;
    btn.classList.add("btn-secondary");
    btn.classList.remove("btn-success");
    btn.innerHTML = '<i class="fa-solid fa-check"></i> Installed';
  });
}

async function installApp() {
  if (window.matchMedia("(display-mode: standalone)").matches) return;
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    return;
  }
  showToast(
    "Install prompt not provided by browser. Use browser menu to install.",
    "error"
  );
}

function normalizeDigits(v) {
  return String(v || "").replace(/\D/g, "");
}

function getSelectedAgentIds(containerSelector) {
  return [...document.querySelectorAll(`${containerSelector} input[type=checkbox]:checked`)]
    .map((c) => Number(c.value))
    .filter((n) => Number.isFinite(n));
}

function getSelectedManagerIds(containerSelector) {
  return [...document.querySelectorAll(`${containerSelector} input[type=checkbox]:checked`)]
    .map((c) => Number(c.value))
    .filter((n) => Number.isFinite(n));
}

function renderAgentCheckboxes(containerId, selected = []) {
  const wrap = document.getElementById(containerId);
  if (!wrap) return;
  if (!agentsData.length) {
    wrap.innerHTML = `<small style="color:var(--text-muted);">No agents created yet.</small>`;
    return;
  }
  wrap.innerHTML = agentsData
    .map(
      (a) => `<label class="checkbox-label"><input type="checkbox" value="${a.id}" ${
        selected.includes(Number(a.id)) || selected.includes(a.id) ? "checked" : ""
      }> ${escapeHtml(a.username || a.phone)}</label>`
    )
    .join("");
}

function renderManagerCheckboxes(containerId, selected = []) {
  const wrap = document.getElementById(containerId);
  if (!wrap) return;
  if (!managersData.length) {
    wrap.innerHTML = `<small style="color:var(--text-muted);">No managers created yet.</small>`;
    return;
  }
  wrap.innerHTML = managersData
    .map(
      (m) => `<label class="checkbox-label"><input type="checkbox" value="${m.id}" ${
        selected.includes(Number(m.id)) || selected.includes(m.id) ? "checked" : ""
      }> ${escapeHtml(m.username || m.phone)}</label>`
    )
    .join("");
}

function isTabActive(name) {
  return Boolean(document.getElementById("tab-" + name)?.classList.contains("active"));
}

/** Live update: reload only what is on screen right now. */
async function refreshVisibleView() {
  const slotsPage = document.getElementById("page-group-slots");
  if (groupSlotDetailCode && slotsPage && !slotsPage.hidden) {
    await reloadGroupSlotsPage();
    return;
  }
  const jobs = [];
  if (isTabActive("dashboard")) jobs.push(loadDashboard());
  if (isTabActive("groups") && userRole === "admin") jobs.push(loadGroupsPage());
  if (isTabActive("mygroups") && userRole === "agent") jobs.push(loadMyGroups());
  if (isTabActive("sessions")) jobs.push(loadAllSessions());
  if (isTabActive("klreport") && userRole === "admin") jobs.push(loadKlReportPage());
  await Promise.all(jobs);
}

connectLiveUpdates(refreshVisibleView);

document.addEventListener("DOMContentLoaded", async () => {
  checkAuth();
  await syncUserRole();
  applyRoleUI();
  setupInstallPrompt();
  setupPwaUpdateUX();
  window.addEventListener("popstate", onPopState);
  const todayIso = getTodayIndiaIso();
  document.getElementById("sessionDate").value = todayIso;
  const klFrom = document.getElementById("klRepFrom");
  const klTo = document.getElementById("klRepTo");
  if (klFrom) klFrom.value = todayIso;
  if (klTo) klTo.value = todayIso;
  if (typeof bindBillingActionDelegation === "function") {
    bindBillingActionDelegation({
      showToast,
      onRefresh: refreshVisibleView,
      onLegacyBillView: openBillPreview,
      onLegacyBillDownload: downloadSessionBill,
    });
  }
  if (userRole === "admin") {
    await loadAgents();
    await loadManagers();
    if (!isImpersonating) await loadAdminIdentity();
    warnIfNearPlanLimit();
  }
  await loadDashboard();
  if (userRole === "admin") await loadGroupsPage();
  if (userRole === "agent") await loadMyGroups();
  await loadAllSessions();

  const pathSlots = window.location.pathname.match(/^\/group\/([^/]+)\/slots\/?$/);
  if (pathSlots) {
    showGroupSlotsUI(decodeURIComponent(pathSlots[1]).toUpperCase(), {
      skipHistory: true,
      preserveDate: false,
    });
  }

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
        const d = await res.json().catch(() => ({}));
        return showToast(d.error || "Upload failed", "error");
      }
      showToast("Bill uploaded");
      reloadGroupSlotsPage();
    });
  }

  const openGroupFromClick = (e) => {
    const accordion = e.target.closest("[data-accordion-trigger]");
    if (accordion) {
      e.preventDefault();
      e.stopPropagation();
      toggleSessionAccordion(accordion);
      return;
    }
    if (e.target.closest(".session-accordion-panel .actions, .entity-card-actions")) {
      return;
    }
    const t = e.target.closest("[data-open-group]");
    if (t) {
      const c = t.getAttribute("data-open-group");
      if (c) openGroupSlotDetail(c);
    }
  };
  const groupsCards = document.getElementById("groupsCards");
  if (groupsCards) {
    groupsCards.addEventListener("click", openGroupFromClick);
    groupsCards.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const card = e.target.closest("[data-open-group]");
      if (!card || e.target.closest("button")) return;
      e.preventDefault();
      openGroupSlotDetail(card.getAttribute("data-open-group"));
    });
  }
  const agentsCards = document.getElementById("agentsCards");
  if (agentsCards) {
    agentsCards.addEventListener("click", (e) => {
      if (e.target.closest(".entity-card-actions")) return;
      const card = e.target.closest("[data-agent-id]");
      if (card) selectAgent(card.getAttribute("data-agent-id"));
    });
    agentsCards.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const card = e.target.closest("[data-agent-id]");
      if (!card || e.target.closest("button")) return;
      e.preventDefault();
      selectAgent(card.getAttribute("data-agent-id"));
    });
  }
  const managersCards = document.getElementById("managersCards");
  if (managersCards) {
    managersCards.addEventListener("click", (e) => {
      if (e.target.closest(".entity-card-actions")) return;
      const card = e.target.closest("[data-manager-id]");
      if (card) selectManager(card.getAttribute("data-manager-id"));
    });
    managersCards.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const card = e.target.closest("[data-manager-id]");
      if (!card || e.target.closest("button")) return;
      e.preventDefault();
      selectManager(card.getAttribute("data-manager-id"));
    });
  }
  const myGroupsTbody = document.getElementById("myGroupsTable");
  if (myGroupsTbody) myGroupsTbody.addEventListener("click", openGroupFromClick);
  ["dashboardTable", "slotProgress", "groupsTable", "groupsCards"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("click", handleGroupActionClick);
    el.addEventListener("click", openGroupFromClick);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAddGroupModal();
      closeCreateAgentModal();
      closeCreateManagerModal();
      closeModal();
    }
  });

  hideAppSplash();
  setPageChrome(currentTab);
});

async function syncUserRole() {
  try {
    const res = await fetch("/api/me", { headers: getAuthHeaders() });
    if (res.status === 401) {
      logout();
      return;
    }
    const data = await res.json();
    userRole = data?.role || localStorage.getItem("userRole") || "";
    if (userRole) localStorage.setItem("userRole", userRole);
    isImpersonating = Boolean(data?.impersonating);
    if (isImpersonating) {
      localStorage.setItem("impersonatingOrg", data.orgName || "");
      document.body.classList.add("is-impersonating");
      renderImpersonationBanner(data.orgName);
    } else {
      localStorage.removeItem("impersonatingOrg");
    }
    if (userRole === "agent") {
      window.location.href = "/agent.html";
      return;
    }
    if (userRole === "manager") {
      window.location.href = "/manager.html";
      return;
    }
  } catch {
    userRole = localStorage.getItem("userRole") || "";
  }
}

function setupPwaUpdateUX() {
  ["click", "keydown", "touchstart", "mousemove", "scroll"].forEach((ev) => {
    window.addEventListener(
      ev,
      () => {
        lastUserActivityAt = Date.now();
      },
      { passive: true }
    );
  });

  document.addEventListener("pwa:update-available", () => {
    pwaUpdatePending = true;
    pwaUpdateDismissed = false;
    showUpdateBanner();
  });

  document.addEventListener("pwa:update-applied", () => {
    pwaUpdatePending = false;
    hideUpdateBanner();
  });

  // Safe auto-refresh: only when update is pending, visible tab, and idle for 60s.
  setInterval(() => {
    if (!pwaUpdatePending || pwaUpdateDismissed) return;
    if (document.hidden) return;
    const idleMs = Date.now() - lastUserActivityAt;
    if (idleMs >= 60_000) {
      applyPwaUpdate();
    }
  }, 10_000);
}

function showUpdateBanner() {
  const b = document.getElementById("updateBanner");
  if (!b) return;
  b.style.display = "flex";
}

function hideUpdateBanner() {
  const b = document.getElementById("updateBanner");
  if (!b) return;
  b.style.display = "none";
}

function dismissPwaUpdate() {
  pwaUpdateDismissed = true;
  hideUpdateBanner();
}

function applyPwaUpdate() {
  try {
    const ok = typeof window.__applyPwaUpdate === "function" && window.__applyPwaUpdate();
    if (!ok) {
      showToast("Checking for update... please try again in a moment.", "error");
    }
  } catch {
    showToast("Unable to apply update right now.", "error");
  }
}

async function loadSlotResultsStripForAdmin(targetId, dateStr) {
  const el = document.getElementById(targetId);
  if (!el || typeof renderSlotResultsBarHtml !== "function") return;
  const d = dateStr || getTodayIndiaIso();
  try {
    const res = await fetch(`/api/slot-results?date=${encodeURIComponent(d)}`, { headers: getAuthHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    el.innerHTML = renderSlotResultsBarHtml(d, ["1PM", "3PM", "6PM", "8PM"], data.results || [], {
      canEdit: userRole === "admin" || userRole === "manager",
    });
  } catch {}
}

async function loadDashboard() {
  try {
    const todayStr = getTodayIndiaIso();
    loadSlotResultsStripForAdmin("dashboardSlotResultsBar", todayStr);
    const [statsRes, sessionsRes, analyticsRes] = await Promise.all([
      fetch("/api/dashboard/stats", { headers: getAuthHeaders() }),
      fetch("/api/dashboard/sessions", { headers: getAuthHeaders() }),
      fetch("/api/dashboard/analytics?days=7", { headers: getAuthHeaders() }),
    ]);
    if (statsRes.status === 401 || sessionsRes.status === 401) return logout();

    const stats = await statsRes.json();
    dashboardData = await sessionsRes.json();

    document.getElementById("statGroups").textContent = stats.totalGroups;
    document.getElementById("statActive").textContent = stats.activeSessions;
    document.getElementById("statEnded").textContent = stats.endedToday;
    document.getElementById("statMessages").textContent = stats.totalMessagesToday;

    renderDashboardTable();
    if (analyticsRes.ok) {
      const analytics = await analyticsRes.json();
      renderSlotProgress(analytics);
      renderCharts(analytics);
    }
    if (userRole === "admin") renderGroupsCards();
  } catch (err) {
    console.error(err);
  }
}

function isLiveStatus(status) {
  return status === "started" || status === "receiving";
}

function renderDashboardTable() {
  const tbody = document.getElementById("dashboardTable");
  if (!tbody) return;
  const live = dashboardData.filter((g) => isLiveStatus(g.status));
  const countEl = document.getElementById("liveGroupsCount");
  if (countEl) countEl.textContent = String(live.length);
  const q = (dashboardSearch || "").toLowerCase();
  const filtered = live.filter((g) => String(g.group_code || "").toLowerCase().includes(q));
  if (!filtered.length) {
    const msg = live.length
      ? "No live groups match your search."
      : "No groups are live right now. They appear here as soon as an agent starts a slot.";
    tbody.innerHTML = `<tr><td colspan="7" class="empty">${msg}</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered
    .map((g) => {
      const gc = escapeHtml(g.group_code);
      const status = escapeHtml(g.status);
      return `<tr>
        <td>
          <button type="button" class="btn btn-link dashboard-group-open" data-open-group="${gc}"><strong>${gc}</strong></button>
        </td>
        <td>${escapeHtml(formatTimesCell(g.times))}</td>
        <td><span class="badge badge-${status}">${status.replace(/_/g, " ")}</span></td>
        <td>${escapeHtml(g.slot || "-")}</td>
        <td>${g.message_count || 0}</td>
        <td>${escapeHtml(g.owner_phone || "-")}</td>
        <td class="actions">
          <button type="button" class="btn btn-secondary btn-sm dashboard-group-open" data-open-group="${gc}" title="View by time slot" aria-label="View ${gc} by time slot"><i class="fa-solid fa-clock"></i></button>
          ${
            canDownloadExcel()
              ? `<button type="button" class="btn btn-success btn-sm" data-group-action="report" data-code="${gc}" title="Group report" aria-label="Download ${gc} group report"><i class="fa-solid fa-chart-bar"></i></button>`
              : ""
          }
        </td>
      </tr>`;
    })
    .join("");
}

function filterDashboardGroups() {
  dashboardSearch = document.getElementById("dashboardSearch")?.value || "";
  renderDashboardTable();
}

function chartColors() {
  const styles = getComputedStyle(document.documentElement);
  return {
    blue: styles.getPropertyValue("--accent").trim() || "#3B82F6",
    green: styles.getPropertyValue("--success").trim() || "#22C55E",
    orange: styles.getPropertyValue("--warning").trim() || "#F59E0B",
    purple: "#8B5CF6",
    muted: styles.getPropertyValue("--text-muted").trim() || "#94A3B8",
    text: styles.getPropertyValue("--text").trim() || "#0F172A",
  };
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
        datasets: [
          {
            label: "Messages",
            data: byGroup.map((g) => g.messages),
            backgroundColor: colors.blue,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: reduceMotion ? false : { duration: 700 },
        scales: {
          x: { ticks: { color: colors.text }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { color: colors.text } },
        },
        plugins: { legend: { display: false } },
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
            backgroundColor: "transparent",
            tension: 0.35,
          },
          {
            label: "Messages",
            data: series.map((d) => d.messages),
            borderColor: colors.blue,
            backgroundColor: "transparent",
            tension: 0.35,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: reduceMotion ? false : { duration: 700 },
        scales: {
          x: { ticks: { color: colors.text, maxRotation: 0 }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { color: colors.text } },
        },
        plugins: { legend: { position: "bottom", labels: { color: colors.text } } },
      },
    });
  }
}

function formatTimesCell(times) {
  if (Array.isArray(times)) return times.join(", ");
  if (typeof times === "string") return times;
  return "";
}

function sessionRowActions(sessionLike, groupCode) {
  const downloadBtn =
    canDownloadExcel() && sessionLike.status === "excel_ready" && sessionLike.session_id
      ? `<button type="button" class="btn btn-success btn-sm" onclick="event.stopPropagation();downloadExcel(${sessionLike.session_id})"><i class="fa-solid fa-download"></i> Excel</button>`
      : sessionLike.status === "excel_ready"
        ? `<span class="badge badge-excel_ready">Excel ready</span>`
        : "";
  const gc = escapeHtml(groupCode);
  const reportBtn = canDownloadExcel()
    ? `<button type="button" class="btn btn-secondary btn-sm" data-group-action="report" data-code="${gc}"><i class="fa-solid fa-chart-bar"></i></button>`
    : "";
  return `${downloadBtn}${reportBtn}`;
}

function renderSessionAccordion(g) {
  const others = Array.isArray(g.other_sessions) ? g.other_sessions : [];
  const status = g.status || "idle";
  const statusLabel = String(status).replace(/_/g, " ");
  const primaryLine = g.slot
    ? `${escapeHtml(g.slot)} · ${escapeHtml(statusLabel)} · ${g.message_count || 0} msgs`
    : "No session today";
  const extraCount = others.length;
  const panelId = `sess-panel-${escapeHtml(g.group_code)}`;

  const otherRows = others
    .map((o) => {
      const st = String(o.status || "idle").replace(/_/g, " ");
      return `<li class="session-accordion-item">
        <div class="session-accordion-item-main">
          <span class="badge badge-${escapeHtml(o.status || "idle")}">${escapeHtml(st)}</span>
          <strong>${escapeHtml(o.slot || "—")}</strong>
          <span class="muted">${o.message_count || 0} msgs · ${escapeHtml(o.owner_phone || "—")}</span>
        </div>
        <div class="actions">${sessionRowActions(o, g.group_code)}</div>
      </li>`;
    })
    .join("");

  return `<div class="session-accordion">
    <button type="button" class="session-accordion-trigger" aria-expanded="false" aria-controls="${panelId}" data-accordion-trigger>
      <span class="session-accordion-summary">
        <span class="badge badge-${escapeHtml(status)}">${escapeHtml(statusLabel)}</span>
        <span>${primaryLine}</span>
      </span>
      <span class="session-accordion-meta">
        ${extraCount ? `<span class="chip">+${extraCount} more</span>` : ""}
        <i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
      </span>
    </button>
    <div class="session-accordion-panel" id="${panelId}" hidden>
      <div class="session-accordion-primary">
        <div>
          <div class="muted">Primary today</div>
          <strong>${escapeHtml(g.slot || "—")}</strong>
          <span class="muted"> · ${escapeHtml(g.owner_phone || "—")}</span>
        </div>
        <div class="actions">${sessionRowActions(g, g.group_code)}</div>
      </div>
      ${
        otherRows
          ? `<ul class="session-accordion-list">${otherRows}</ul>`
          : `<p class="muted session-accordion-empty">No other sessions today.</p>`
      }
    </div>
  </div>`;
}

function toggleSessionAccordion(trigger) {
  const panelId = trigger.getAttribute("aria-controls");
  const panel = panelId ? document.getElementById(panelId) : null;
  if (!panel) return;
  const open = trigger.getAttribute("aria-expanded") === "true";
  const next = !open;
  trigger.setAttribute("aria-expanded", String(next));
  panel.hidden = !next;
  trigger.classList.toggle("is-open", next);
}

function filterGroups() {
  currentSearch = document.getElementById("searchInput")?.value || "";
  renderGroupsCards();
}

function formatSessionDateTime(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
  } catch {
    return "—";
  }
}

function billViewUrl(sessionId) {
  const t = encodeURIComponent(localStorage.getItem("authToken") || "");
  return `/api/sessions/${sessionId}/bill/view?token=${t}`;
}

function billDownloadUrl(sessionId) {
  const t = encodeURIComponent(localStorage.getItem("authToken") || "");
  return `/api/sessions/${sessionId}/bill/file?token=${t}`;
}

function downloadSessionBill(sessionId) {
  window.open(billDownloadUrl(sessionId), "_blank");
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
  const img = document.getElementById("billPreviewImg");
  const modal = document.getElementById("billPreviewModal");
  if (img) img.src = "";
  if (modal) {
    modal.classList.remove("show");
    modal.setAttribute("aria-hidden", "true");
  }
}

function triggerBillUpload(sessionId) {
  billUploadTargetSessionId = sessionId;
  document.getElementById("billImageUploadInput")?.click();
}

async function removeSessionBill(sessionId) {
  if (!confirm("Remove this bill image? This cannot be undone.")) return;
  const res = await fetch(`/api/sessions/${sessionId}/bill`, {
    method: "DELETE",
    headers: getAuthHeaders(),
  });
  if (res.status === 401) return logout();
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    return showToast(d.error || "Could not remove bill", "error");
  }
  showToast("Bill removed");
  reloadGroupSlotsPage();
}

function onPopState() {
  const m = window.location.pathname.match(/^\/group\/([^/]+)\/slots\/?$/);
  if (m) {
    showGroupSlotsUI(decodeURIComponent(m[1]).toUpperCase(), {
      skipHistory: true,
      preserveDate: true,
    });
  } else {
    hideGroupSlotsUI({ skipHistory: true });
    restoreActiveTabChrome();
  }
}

function showGroupSlotsUI(code, opts = {}) {
  groupSlotDetailCode = code;
  const bundle = document.getElementById("mainTabsBundle");
  const page = document.getElementById("page-group-slots");
  if (bundle) bundle.hidden = true;
  if (page) page.hidden = false;
  const titleEl = document.getElementById("groupSlotPageTitle");
  if (titleEl) titleEl.textContent = `${code} · time slots`;
  setPageChrome(currentTab, {
    title: `${code} · slots`,
    greeting: "Time slots and bills for the selected day",
  });
  const dateEl = document.getElementById("groupSlotPageDate");
  if (dateEl && !opts.preserveDate) {
    dateEl.value = getTodayIndiaIso();
  }
  closeSidebar();
  reloadGroupSlotsPage();
}

function hideGroupSlotsUI() {
  groupSlotDetailCode = null;
  const bundle = document.getElementById("mainTabsBundle");
  const page = document.getElementById("page-group-slots");
  if (bundle) bundle.hidden = false;
  if (page) page.hidden = true;
}

function openGroupSlotDetail(code) {
  if (!code) return;
  const c = String(code).trim().toUpperCase();
  history.pushState({ klView: "group-slots", code: c }, "", `/group/${encodeURIComponent(c)}/slots`);
  showGroupSlotsUI(c, { skipHistory: true, preserveDate: false });
}

function closeGroupSlotsPage() {
  if (window.history.state && window.history.state.klView === "group-slots") {
    history.back();
  } else {
    history.replaceState({}, "", "/");
    hideGroupSlotsUI();
    restoreActiveTabChrome();
  }
}

async function reloadGroupSlotsPage() {
  if (!groupSlotDetailCode) return;
  const dateEl = document.getElementById("groupSlotPageDate");
  const date = dateEl?.value || getTodayIndiaIso();
  const cards = document.getElementById("groupSlotCards");
  if (cards) {
    cards.innerHTML =
      '<p class="empty" style="grid-column:1/-1;text-align:center;padding:24px;">Loading…</p>';
  }
  try {
    const res = await fetch(
      `/api/dashboard/groups/${encodeURIComponent(groupSlotDetailCode)}/slot-detail?date=${encodeURIComponent(date)}`,
      { headers: getAuthHeaders() }
    );
    if (res.status === 401) return logout();
    if (res.status === 403 || res.status === 404) {
      showToast("Could not load this group.", "error");
      closeGroupSlotsPage();
      return;
    }
    const data = await res.json();
    const titleEl = document.getElementById("groupSlotPageTitle");
    if (titleEl) titleEl.textContent = `${data.code} · time slots · ${data.date}`;
    loadSlotResultsStripForAdmin("groupSlotsResultsBar", data.date);
    renderGroupSlotCards(data);
  } catch (e) {
    console.error(e);
    if (cards) {
      cards.innerHTML =
        '<p class="empty" style="grid-column:1/-1;text-align:center;padding:24px;">Failed to load.</p>';
    }
  }
}

function renderGroupSlotCards(data) {
  const cards = document.getElementById("groupSlotCards");
  if (!cards) return;
  const slots = data.slots || [];
  const dateLabel = escapeHtml(data.date || "");
  const allowBillUpload = canUploadBill();
  if (!slots.length) {
    cards.innerHTML = `<p class="empty" style="grid-column:1/-1;text-align:center;padding:24px;">No time slots configured for this group.</p>`;
    return;
  }
  cards.innerHTML = slots
    .map(({ slot, session }) => {
      const slotEsc = escapeHtml(slot);
      if (!session) {
        return `<article class="slot-card">
          <h4><span>${slotEsc}</span><span class="badge badge-idle">Idle</span></h4>
          <p class="slot-card-meta">No session on ${dateLabel}. Final bill can be added once a session exists for this slot.</p>
        </article>`;
      }
      const statusClass = "badge badge-" + session.status;
      const statusLabel = escapeHtml(String(session.status).replace(/_/g, " "));
      const excelBtn =
        canDownloadExcel() && session.status === "excel_ready" && session.has_excel
          ? `<button type="button" class="btn btn-success btn-sm" onclick="downloadExcel(${session.id})"><i class="fa-solid fa-download"></i> Bot Excel</button>`
          : session.status === "excel_ready"
            ? `<span class="badge badge-excel_ready">Excel ready</span>`
            : "";
      const endedRow = session.ended_at
        ? `<span><strong>Ended:</strong> ${escapeHtml(formatSessionDateTime(session.ended_at))}</span>`
        : "";
      const inAppBilling =
        typeof renderSessionBillingActionsHtml === "function"
          ? renderSessionBillingActionsHtml(
              { ...session, slot },
              { role: userRole || "admin", dateStr: data.date }
            )
          : "";

      let billBlock = "";
      if (session.has_bill) {
        const vUrl = billViewUrl(session.id);
        billBlock = `
        <div class="slot-bill-block">
          <p class="slot-bill-label"><strong>Manual bill image</strong></p>
          <div class="slot-bill-thumb-wrap">
            <img src="${vUrl}" alt="" class="slot-bill-thumb" loading="lazy" onclick="openBillPreview(${session.id})" />
          </div>
          <div class="slot-card-actions slot-bill-actions">
            <button type="button" class="btn btn-secondary btn-sm" onclick="openBillPreview(${session.id})"><i class="fa-solid fa-eye"></i> View</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="downloadSessionBill(${session.id})"><i class="fa-solid fa-download"></i> Download</button>
            ${
              allowBillUpload
                ? `<button type="button" class="btn btn-danger btn-sm" onclick="removeSessionBill(${session.id})"><i class="fa-solid fa-trash"></i> Remove bill</button>`
                : ""
            }
          </div>
        </div>`;
      } else if (allowBillUpload) {
        billBlock = `
        <details class="slot-bill-block" style="margin-top:8px">
          <summary class="muted small" style="cursor:pointer">Manual bill image fallback</summary>
          <div style="margin-top:8px">
            <button type="button" class="btn btn-secondary btn-sm" onclick="triggerBillUpload(${session.id})"><i class="fa-solid fa-upload"></i> Upload image</button>
          </div>
        </details>`;
      }

      return `<article class="slot-card">
        <h4><span>${slotEsc}</span><span class="${statusClass}">${statusLabel}</span></h4>
        <div class="slot-card-meta">
          <span><strong>Messages:</strong> ${session.message_count ?? 0}</span>
          <span><strong>Owner:</strong> ${escapeHtml(session.owner_phone || "—")}</span>
          ${session.slot_result ? `<span><strong>Result:</strong> <code>${escapeHtml(session.slot_result)}</code></span>` : ""}
          <span><strong>Started:</strong> ${escapeHtml(formatSessionDateTime(session.created_at))}</span>
          ${endedRow}
        </div>
        <div class="slot-card-actions" style="flex-wrap:wrap;gap:6px">${excelBtn}${inAppBilling}</div>
        ${billBlock}
      </article>`;
    })
    .join("");
}

async function loadMyGroups() {
  if (userRole !== "agent") return;
  const tbody = document.getElementById("myGroupsTable");
  if (!tbody) return;
  try {
    const res = await fetch("/api/groups", { headers: getAuthHeaders() });
    if (res.status === 401) return logout();
    const groups = await res.json();
    if (!Array.isArray(groups) || !groups.length) {
      tbody.innerHTML =
        '<tr><td colspan="3" class="empty">No groups assigned yet. Ask an admin to assign you.</td></tr>';
      return;
    }
    tbody.innerHTML = groups
      .map((g) => {
        const slots = formatTimesCell(g.times) || "—";
        const created = g.created_at
          ? new Date(g.created_at).toLocaleDateString(undefined, {
              year: "numeric",
              month: "short",
              day: "numeric",
            })
          : "—";
        const c = escapeHtml(g.code);
        return `<tr>
        <td>
          <button type="button" class="btn btn-link" data-open-group="${c}"><strong>${c}</strong></button>
        </td>
        <td>${escapeHtml(slots)}</td>
        <td>${escapeHtml(created)}</td>
      </tr>`;
      })
      .join("");
  } catch (err) {
    console.error(err);
    tbody.innerHTML =
      '<tr><td colspan="3" class="empty">Could not load your groups. Try again.</td></tr>';
  }
}

async function loadAgents() {
  if (userRole !== "admin") return;
  const res = await fetch("/api/agents", { headers: getAuthHeaders() });
  if (res.status === 401) return logout();
  if (res.status === 403) return;
  agentsData = await res.json();
  renderAgentCheckboxes("addGroupAgentCheckboxes");
  renderAgentsTable();
}

async function loadManagers() {
  if (userRole !== "admin") return;
  const res = await fetch("/api/managers", { headers: getAuthHeaders() });
  if (res.status === 401) return logout();
  if (res.status === 403) return;
  managersData = await res.json();
  renderManagerCheckboxes("addGroupManagerCheckboxes");
  renderManagersTable();
}

async function loadManagersPage() {
  if (userRole !== "admin") return;
  const dateInput = document.getElementById("managerDetailDate");
  if (dateInput && !dateInput.value) {
    dateInput.value = getTodayIndiaIso();
  }
  await loadManagers();
  if (selectedManagerId) await selectManager(selectedManagerId);
}

function renderManagersTable() {
  const wrap = document.getElementById("managersCards");
  if (!wrap) return;
  if (!managersData.length) {
    wrap.innerHTML = `<div class="empty-state"><p>No managers yet.</p><button type="button" class="btn btn-primary" onclick="openCreateManagerModal()"><i class="fa-solid fa-plus"></i> Create manager</button></div>`;
    return;
  }
  wrap.innerHTML = managersData
    .map((m) => {
      const selected = selectedManagerId === m.id ? " is-selected" : "";
      return `<article class="entity-card entity-card--agent${selected}" role="button" tabindex="0" data-manager-id="${m.id}">
        <div class="entity-card-top">
          <div class="entity-avatar" aria-hidden="true">${escapeHtml((m.username || m.phone || "?").slice(0, 1).toUpperCase())}</div>
          <div>
            <h3>${escapeHtml(m.username || "Manager")}</h3>
            <p class="muted">${escapeHtml(m.phone || "—")}</p>
          </div>
        </div>
        <div class="entity-card-meta">Created ${m.created_at ? new Date(m.created_at).toLocaleDateString() : "—"}</div>
        <div class="entity-card-actions">
          <button type="button" class="btn btn-primary btn-sm" onclick="event.stopPropagation();selectManager(${m.id})"><i class="fa-solid fa-eye"></i> Open</button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="event.stopPropagation();resetManagerPassword(${m.id})"><i class="fa-solid fa-key"></i></button>
          <button type="button" class="btn btn-danger btn-sm" onclick="event.stopPropagation();deleteManager(${m.id})"><i class="fa-solid fa-trash"></i></button>
        </div>
      </article>`;
    })
    .join("");
}

function openCreateManagerModal() {
  const modal = document.getElementById("createManagerModal");
  if (!modal) return;
  document.getElementById("newManagerUsername").value = "";
  document.getElementById("newManagerPhone").value = "";
  document.getElementById("newManagerPassword").value = "";
  modal.classList.add("show");
  document.getElementById("newManagerUsername").focus();
}

function closeCreateManagerModal() {
  document.getElementById("createManagerModal")?.classList.remove("show");
}

async function createManager() {
  const username = (document.getElementById("newManagerUsername").value || "").trim();
  const phone = normalizeDigits(document.getElementById("newManagerPhone").value);
  const password = document.getElementById("newManagerPassword").value;
  if (!username || !phone || !password || password.length < 4) {
    return showToast("Enter username, phone and password (min 4 chars).", "error");
  }
  const res = await fetch("/api/managers", {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ username, phone, password }),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to create manager", "error");
  showToast("Manager created");
  closeCreateManagerModal();
  await loadManagersPage();
  await loadGroupsPage();
  if (data.manager?.id) await selectManager(data.manager.id);
}

async function deleteManager(id) {
  if (!confirm("Delete this manager?")) return;
  const res = await fetch(`/api/managers/${id}`, { method: "DELETE", headers: getAuthHeaders() });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to delete manager", "error");
  showToast("Manager deleted");
  if (selectedManagerId === Number(id)) {
    selectedManagerId = null;
    const card = document.getElementById("managerDetailCard");
    if (card) card.hidden = true;
  }
  await loadManagersPage();
  await loadGroupsPage();
}

async function selectManager(id) {
  selectedManagerId = Number(id);
  renderManagersTable();
  const card = document.getElementById("managerDetailCard");
  const dateInput = document.getElementById("managerDetailDate");
  if (!card) return;
  card.hidden = false;
  if (dateInput && !dateInput.value) {
    dateInput.value = getTodayIndiaIso();
  }
  await reloadSelectedManagerDetail();
  card.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function reloadSelectedManagerDetail() {
  if (!selectedManagerId) return;
  const date = document.getElementById("managerDetailDate")?.value || "";
  const res = await fetch(
    `/api/managers/${selectedManagerId}?date=${encodeURIComponent(date)}`,
    { headers: getAuthHeaders() }
  );
  if (res.status === 401) return logout();
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    return showToast(data.error || "Failed to load manager details", "error");
  }
  const data = await res.json();
  const manager = data.manager || {};
  document.getElementById("managerDetailTitle").textContent =
    `Manager · ${manager.username || manager.phone || "#" + manager.id}`;
  document.getElementById("managerDetailMeta").innerHTML = `
    <div><strong>Username:</strong> ${escapeHtml(manager.username || "—")}</div>
    <div><strong>Phone:</strong> ${escapeHtml(manager.phone || "—")}</div>
    <div><strong>Created:</strong> ${manager.created_at ? new Date(manager.created_at).toLocaleString() : "—"}</div>
  `;
  const summary = data.summary || {};
  document.getElementById("managerDetailSummary").innerHTML = `
    <div class="stat-card"><div class="stat-info"><h3>${summary.totalGroups ?? 0}</h3><p>Assigned groups</p></div></div>
    <div class="stat-card"><div class="stat-info"><h3>${summary.activeSessions ?? 0}</h3><p>Active sessions</p></div></div>
    <div class="stat-card"><div class="stat-info"><h3>${summary.endedToday ?? 0}</h3><p>Excel ready</p></div></div>
    <div class="stat-card"><div class="stat-info"><h3>${summary.totalMessagesToday ?? 0}</h3><p>Messages</p></div></div>
  `;
  const tbody = document.getElementById("managerDetailGroups");
  const groups = data.groups || [];
  if (!groups.length) {
    tbody.innerHTML =
      '<tr><td colspan="6" class="empty">No groups assigned yet. Assign this manager from the Groups tab.</td></tr>';
    return;
  }
  tbody.innerHTML = groups
    .map(
      (g) => `<tr>
      <td><strong>${escapeHtml(g.code)}</strong></td>
      <td>${escapeHtml((g.times || []).join(", ") || "—")}</td>
      <td>${g.totalSessions ?? 0}</td>
      <td>${g.activeSessions ?? 0}</td>
      <td>${g.excelReady ?? 0}</td>
      <td>${g.totalMessages ?? 0}</td>
    </tr>`
    )
    .join("");
}

async function resetManagerPassword(id) {
  const newPassword = prompt("Enter new password for this manager (min 4 chars):");
  if (!newPassword) return;
  const res = await fetch(`/api/managers/${id}/reset-password`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ newPassword }),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Reset failed", "error");
  showToast("Manager password reset");
}

function selectedManagerNames(managerIds = []) {
  if (!managerIds.length) return "";
  return managerIds
    .map((id) => managersData.find((m) => m.id === Number(id))?.username || managersData.find((m) => m.id === Number(id))?.phone || `#${id}`)
    .join(", ");
}

async function loadPermissionsSettings() {
  if (userRole !== "admin") return;
  const res = await fetch("/api/settings/permissions", { headers: getAuthHeaders() });
  if (!res.ok) return;
  const data = await res.json();
  const toggle = document.getElementById("managersCanEditGroupsToggle");
  if (toggle) toggle.checked = Boolean(data.managers_can_edit_groups);
  const tbody = document.querySelector("#permissionsMatrix tbody");
  if (!tbody) return;
  const rows = [
    ["See Excel ready status", data.matrix?.excel_status],
    ["Download Excel / reports", data.matrix?.excel_download],
    ["View / download bills", data.matrix?.bill_view_download],
    ["Upload / remove bills", data.matrix?.bill_upload],
    ["Edit groups", data.matrix?.edit_groups],
    ["Manage agents & managers", data.matrix?.manage_staff],
  ];
  const cell = (v) => (v ? "Yes" : "No");
  tbody.innerHTML = rows
    .map(
      ([label, m]) => `<tr>
      <td>${escapeHtml(label)}</td>
      <td>${cell(m?.admin)}</td>
      <td>${cell(m?.manager)}</td>
      <td>${cell(m?.agent)}</td>
    </tr>`
    )
    .join("");
}

async function saveManagersCanEditGroups() {
  const toggle = document.getElementById("managersCanEditGroupsToggle");
  const enabled = Boolean(toggle?.checked);
  const res = await fetch("/api/settings/permissions", {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ managers_can_edit_groups: enabled }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return showToast(data.error || "Failed to save", "error");
  showToast(enabled ? "Managers can edit assigned groups" : "Managers cannot edit groups");
  await loadPermissionsSettings();
}

async function loadAgentsPage() {
  if (userRole !== "admin") return;
  const dateInput = document.getElementById("agentDetailDate");
  if (dateInput && !dateInput.value) {
    dateInput.value = getTodayIndiaIso();
  }
  await loadAgents();
  if (selectedAgentId) {
    await selectAgent(selectedAgentId);
  }
}

function renderAgentsTable() {
  const wrap = document.getElementById("agentsCards");
  const tbody = document.getElementById("agentsAdminTable");
  if (!wrap && !tbody) return;
  if (!agentsData.length) {
    if (wrap) wrap.innerHTML = `<div class="empty-state"><p>No agents yet.</p><button type="button" class="btn btn-primary" onclick="openCreateAgentModal()"><i class="fa-solid fa-plus"></i> Create agent</button></div>`;
    if (tbody) tbody.innerHTML = "";
    return;
  }
  if (wrap) {
    wrap.innerHTML = agentsData
      .map((a) => {
        const selected = selectedAgentId === a.id ? " is-selected" : "";
        return `<article class="entity-card entity-card--agent${selected}" role="button" tabindex="0" data-agent-id="${a.id}">
          <div class="entity-card-top">
            <div class="entity-avatar" aria-hidden="true">${escapeHtml((a.username || a.phone || "?").slice(0, 1).toUpperCase())}</div>
            <div>
              <h3>${escapeHtml(a.username || "Agent")}</h3>
              <p class="muted">${escapeHtml(a.phone || "—")}</p>
            </div>
          </div>
          <div class="entity-card-meta">Created ${a.created_at ? new Date(a.created_at).toLocaleDateString() : "—"}</div>
          <div class="entity-card-actions">
            <button type="button" class="btn btn-primary btn-sm" onclick="event.stopPropagation();selectAgent(${a.id})"><i class="fa-solid fa-eye"></i> Open</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="event.stopPropagation();resetAgentPassword(${a.id})"><i class="fa-solid fa-key"></i></button>
            <button type="button" class="btn btn-danger btn-sm" onclick="event.stopPropagation();deleteAgent(${a.id})"><i class="fa-solid fa-trash"></i></button>
          </div>
        </article>`;
      })
      .join("");
  }
  if (tbody) {
    tbody.innerHTML = agentsData
      .map((a) => `<tr><td>${a.id}</td><td>${escapeHtml(a.username || "")}</td><td>${escapeHtml(a.phone || "")}</td></tr>`)
      .join("");
  }
}

function openCreateAgentModal() {
  const modal = document.getElementById("createAgentModal");
  if (!modal) return;
  document.getElementById("newAgentUsername").value = "";
  document.getElementById("newAgentPhone").value = "";
  document.getElementById("newAgentPassword").value = "";
  modal.classList.add("show");
  document.getElementById("newAgentUsername").focus();
}

function closeCreateAgentModal() {
  const modal = document.getElementById("createAgentModal");
  if (modal) modal.classList.remove("show");
}

async function createAgent() {
  const username = (document.getElementById("newAgentUsername").value || "").trim();
  const phone = normalizeDigits(document.getElementById("newAgentPhone").value);
  const password = document.getElementById("newAgentPassword").value;
  if (!username || !phone || !password || password.length < 4) {
    return showToast("Enter username, phone and password (min 4 chars).", "error");
  }
  const res = await fetch("/api/agents", {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ username, phone, password }),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to create agent", "error");
  showToast("Agent created");
  closeCreateAgentModal();
  await loadAgentsPage();
  await loadGroupsPage();
  if (data.agent?.id) await selectAgent(data.agent.id);
}

async function deleteAgent(id) {
  if (!confirm("Delete this agent?")) return;
  const res = await fetch(`/api/agents/${id}`, { method: "DELETE", headers: getAuthHeaders() });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to delete agent", "error");
  showToast("Agent deleted");
  if (selectedAgentId === Number(id)) {
    selectedAgentId = null;
    const card = document.getElementById("agentDetailCard");
    if (card) card.hidden = true;
  }
  await loadAgentsPage();
  await loadGroupsPage();
}

async function selectAgent(id) {
  selectedAgentId = Number(id);
  renderAgentsTable();
  const card = document.getElementById("agentDetailCard");
  const dateInput = document.getElementById("agentDetailDate");
  if (!card) return;
  card.hidden = false;
  if (dateInput && !dateInput.value) {
    dateInput.value = getTodayIndiaIso();
  }
  await reloadSelectedAgentDetail();
  card.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function reloadSelectedAgentDetail() {
  if (!selectedAgentId) return;
  const date = document.getElementById("agentDetailDate")?.value || "";
  const res = await fetch(
    `/api/agents/${selectedAgentId}?date=${encodeURIComponent(date)}`,
    { headers: getAuthHeaders() }
  );
  if (res.status === 401) return logout();
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    return showToast(data.error || "Failed to load agent details", "error");
  }
  const data = await res.json();
  const agent = data.agent || {};
  document.getElementById("agentDetailTitle").textContent =
    `Agent · ${agent.username || agent.phone || "#" + agent.id}`;
  document.getElementById("agentDetailMeta").innerHTML = `
    <div><strong>Username:</strong> ${escapeHtml(agent.username || "—")}</div>
    <div><strong>Phone:</strong> ${escapeHtml(agent.phone || "—")}</div>
    <div><strong>Created:</strong> ${agent.created_at ? new Date(agent.created_at).toLocaleString() : "—"}</div>
  `;
  const summary = data.summary || {};
  document.getElementById("agentDetailSummary").innerHTML = `
    <div class="stat-card"><div class="stat-info"><h3>${summary.totalGroups ?? 0}</h3><p>Assigned groups</p></div></div>
    <div class="stat-card"><div class="stat-info"><h3>${summary.activeSessions ?? 0}</h3><p>Active sessions</p></div></div>
    <div class="stat-card"><div class="stat-info"><h3>${summary.endedToday ?? 0}</h3><p>Excel ready</p></div></div>
    <div class="stat-card"><div class="stat-info"><h3>${summary.totalMessagesToday ?? 0}</h3><p>Messages</p></div></div>
  `;
  const tbody = document.getElementById("agentDetailGroups");
  const groups = data.groups || [];
  if (!groups.length) {
    tbody.innerHTML =
      '<tr><td colspan="6" class="empty">No groups assigned yet. Assign this agent from the Groups tab.</td></tr>';
    return;
  }
  tbody.innerHTML = groups
    .map(
      (g) => `<tr>
      <td><strong>${escapeHtml(g.code)}</strong></td>
      <td>${escapeHtml((g.times || []).join(", ") || "—")}</td>
      <td>${g.totalSessions ?? 0}</td>
      <td>${g.activeSessions ?? 0}</td>
      <td>${g.excelReady ?? 0}</td>
      <td>${g.totalMessages ?? 0}</td>
    </tr>`
    )
    .join("");
}

async function resetAgentPassword(id) {
  const newPassword = prompt("Enter new password for this agent (min 4 chars):");
  if (!newPassword) return;
  const res = await fetch(`/api/agents/${id}/reset-password`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ newPassword }),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Reset failed", "error");
  showToast("Agent password reset");
}

function selectedAgentNames(agentIds = []) {
  if (!agentIds.length) return "<span style='color:var(--text-muted)'>No agents</span>";
  return agentIds
    .map((id) => {
      const a = agentsData.find((x) => x.id === Number(id));
      return escapeHtml(a?.username || a?.phone || `#${id}`);
    })
    .join(", ");
}

function openAddGroupModal() {
  const modal = document.getElementById("addGroupModal");
  if (!modal) return;
  document.getElementById("groupCode").value = "";
  document.querySelectorAll("#addGroupTimeCheckboxes input[type=checkbox]").forEach((c) => (c.checked = false));
  document.querySelectorAll("#addGroupAgentCheckboxes input[type=checkbox]").forEach((c) => (c.checked = false));
  document.querySelectorAll("#addGroupManagerCheckboxes input[type=checkbox]").forEach((c) => (c.checked = false));
  renderAgentCheckboxes("addGroupAgentCheckboxes");
  renderManagerCheckboxes("addGroupManagerCheckboxes");
  modal.classList.add("show");
  document.getElementById("groupCode").focus();
}

function closeAddGroupModal() {
  const modal = document.getElementById("addGroupModal");
  if (modal) modal.classList.remove("show");
}

function sessionByCode(code) {
  return dashboardData.find((d) => d.group_code === code) || null;
}

function renderGroupsCards() {
  const wrap = document.getElementById("groupsCards");
  const tbody = document.getElementById("groupsTable");
  if (!wrap) return;
  const q = (currentSearch || "").toLowerCase();
  const list = allGroupsData.filter((g) => String(g.code || "").toLowerCase().includes(q));
  const countEl = document.getElementById("groupsCount");
  if (countEl) countEl.textContent = String(allGroupsData.length);
  if (!list.length) {
    const msg = allGroupsData.length ? "No groups match your search." : "No groups yet.";
    wrap.innerHTML = `<div class="empty-state"><p>${msg}</p><button type="button" class="btn btn-primary" onclick="openAddGroupModal()"><i class="fa-solid fa-plus"></i> Add group</button></div>`;
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="empty">${msg}</td></tr>`;
    return;
  }
  if (tbody) tbody.innerHTML = list.map(renderGroupTableRow).join("");
  wrap.innerHTML = list
    .map((g) => {
      const sess = sessionByCode(g.code) || {
        group_code: g.code,
        status: "idle",
        slot: null,
        message_count: 0,
        other_sessions: [],
        owner_phone: null,
      };
      const gc = escapeHtml(g.code);
      const times = escapeHtml(formatTimesCell(g.times) || "—");
      const agents = selectedAgentNames(g.agent_ids || []);
      const managers = selectedManagerNames(g.manager_ids || []);
      const managersLine = managers
        ? `<p class="entity-card-agents muted">Managers: ${escapeHtml(managers)}</p>`
        : `<p class="entity-card-agents muted">Managers: <span style="color:var(--text-muted)">None</span></p>`;
      return `<article class="entity-card entity-card--group" data-open-group="${gc}" role="button" tabindex="0">
        <div class="entity-card-top">
          <h3>${gc}</h3>
          <button type="button" class="btn btn-secondary btn-sm" data-open-group="${gc}" title="Open slots">
            <i class="fa-solid fa-clock"></i>
          </button>
        </div>
        <p class="entity-card-times"><i class="fa-solid fa-clock"></i> ${times}</p>
        <p class="entity-card-agents muted">Agents: ${agents}</p>
        ${managersLine}
        ${renderSessionAccordion({ ...sess, group_code: g.code })}
        <div class="entity-card-actions">
          <button type="button" class="btn btn-primary btn-sm" data-group-action="edit" data-code="${gc}"><i class="fa-solid fa-pen"></i> Edit</button>
          <button type="button" class="btn btn-success btn-sm" data-group-action="report" data-code="${gc}"><i class="fa-solid fa-chart-bar"></i></button>
          <button type="button" class="btn btn-danger btn-sm" data-group-action="delete" data-code="${gc}"><i class="fa-solid fa-trash"></i></button>
        </div>
      </article>`;
    })
    .join("");
}

function todaySummaryCell(code) {
  const sess = sessionByCode(code);
  if (!sess || !sess.status || sess.status === "idle") return `<span class="muted">No session yet</span>`;
  const count = 1 + (Array.isArray(sess.other_sessions) ? sess.other_sessions.length : 0);
  const status = escapeHtml(sess.status);
  return `<span class="badge badge-${status}">${status.replace(/_/g, " ")}</span>
    <span class="muted">${escapeHtml(sess.slot || "")}${count > 1 ? ` · ${count} slots` : ""}</span>`;
}

function renderGroupTableRow(g) {
  const gc = escapeHtml(g.code);
  const times = Array.isArray(g.times) ? g.times : [];
  const managers = selectedManagerNames(g.manager_ids || []);
  const created = g.created_at ? new Date(g.created_at).toLocaleDateString() : "—";
  return `<tr>
    <td><button type="button" class="btn btn-link dashboard-group-open" data-open-group="${gc}"><strong>${gc}</strong></button></td>
    <td>${escapeHtml(times.join(", ") || "—")}</td>
    <td>${selectedAgentNames(g.agent_ids || [])}</td>
    <td>${managers ? escapeHtml(managers) : `<span class="muted">None</span>`}</td>
    <td class="groups-today-cell">${todaySummaryCell(g.code)}</td>
    <td>${escapeHtml(created)}</td>
    <td class="actions">
      <button type="button" class="btn btn-primary btn-sm" data-group-action="edit" data-code="${gc}" title="Edit" aria-label="Edit ${gc}"><i class="fa-solid fa-pen"></i></button>
      <button type="button" class="btn btn-danger btn-sm" data-group-action="delete" data-code="${gc}" title="Delete" aria-label="Delete ${gc}"><i class="fa-solid fa-trash"></i></button>
      <button type="button" class="btn btn-success btn-sm" data-group-action="report" data-code="${gc}" title="Group report" aria-label="Download ${gc} group report"><i class="fa-solid fa-chart-bar"></i></button>
    </td>
  </tr>`;
}

function handleGroupActionClick(e) {
  const btn = e.target.closest("[data-group-action]");
  if (!btn) return;
  e.stopPropagation();
  const code = btn.getAttribute("data-code");
  const action = btn.getAttribute("data-group-action");
  if (action === "report") return downloadGroupReport(code);
  if (action === "delete") return deleteGroup(code);
  if (action === "edit") {
    const g = allGroupsData.find((x) => x.code === code);
    if (!g) return;
    openEditModal(
      g.code,
      (g.times || []).join(","),
      (g.agent_ids || []).join(","),
      (g.manager_ids || []).join(",")
    );
  }
}

async function loadGroupsPage() {
  if (userRole !== "admin") return;
  const res = await fetch("/api/groups", { headers: getAuthHeaders() });
  if (res.status === 401) return logout();
  allGroupsData = await res.json();
  if (!dashboardData.length) {
    try {
      const sessionsRes = await fetch("/api/dashboard/sessions", { headers: getAuthHeaders() });
      if (sessionsRes.ok) dashboardData = await sessionsRes.json();
    } catch {
      /* ignore */
    }
  }
  renderGroupsCards();
}

async function addGroup() {
  const code = document.getElementById("groupCode").value.trim();
  const times = [...document.querySelectorAll("#addGroupTimeCheckboxes input[type=checkbox]:checked")].map(
    (x) => x.value
  );
  const agentIds = getSelectedAgentIds("#addGroupAgentCheckboxes");
  const managerIds = getSelectedManagerIds("#addGroupManagerCheckboxes");
  if (!code || !times.length) return showToast("Enter group code and select time slots.", "error");

  const res = await fetch("/api/groups", {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ code, times, agentIds, managerIds }),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to add group", "error");

  showToast("Group added successfully");
  closeAddGroupModal();
  document.getElementById("groupCode").value = "";
  document.querySelectorAll("#addGroupTimeCheckboxes input[type=checkbox]").forEach((c) => (c.checked = false));
  document.querySelectorAll("#addGroupAgentCheckboxes input[type=checkbox]").forEach((c) => (c.checked = false));
  document.querySelectorAll("#addGroupManagerCheckboxes input[type=checkbox]").forEach((c) => (c.checked = false));
  await loadGroupsPage();
  await loadDashboard();
}

async function deleteGroup(code) {
  if (!confirm(`Delete group "${code}"?`)) return;
  const res = await fetch(`/api/groups/${encodeURIComponent(code)}`, { method: "DELETE", headers: getAuthHeaders() });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to delete", "error");
  showToast("Group deleted");
  await loadGroupsPage();
  await loadDashboard();
  await loadAllSessions();
}

function openEditModal(code, timesCsv, agentCsv = "", managerCsv = "") {
  const times = timesCsv ? timesCsv.split(",") : [];
  const selected = agentCsv ? agentCsv.split(",").filter(Boolean).map(Number) : [];
  const selectedManagers = managerCsv ? managerCsv.split(",").filter(Boolean).map(Number) : [];
  document.getElementById("editOldCode").value = code;
  document.getElementById("editCode").value = code;
  document.querySelectorAll("#editCheckboxes input[type=checkbox]").forEach((cb) => {
    cb.checked = times.includes(cb.value);
  });
  renderAgentCheckboxes("editGroupAgentCheckboxes", selected);
  renderManagerCheckboxes("editGroupManagerCheckboxes", selectedManagers);
  document.getElementById("editModal").classList.add("show");
}

function closeModal() {
  document.getElementById("editModal").classList.remove("show");
}

async function saveEditGroup() {
  const oldCode = document.getElementById("editOldCode").value;
  const newCode = document.getElementById("editCode").value.trim();
  const times = [...document.querySelectorAll("#editCheckboxes input[type=checkbox]:checked")].map((x) => x.value);
  const agentIds = getSelectedAgentIds("#editGroupAgentCheckboxes");
  const managerIds = getSelectedManagerIds("#editGroupManagerCheckboxes");
  if (!newCode || !times.length) return showToast("Enter group code and select time slots.", "error");

  const res = await fetch(`/api/groups/${encodeURIComponent(oldCode)}`, {
    method: "PUT",
    headers: getAuthHeaders(),
    body: JSON.stringify({ newCode, times, agentIds, managerIds }),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to update group", "error");
  showToast("Group updated");
  closeModal();
  await loadGroupsPage();
  await loadDashboard();
}

async function loadAllSessions() {
  const date = document.getElementById("sessionDate").value;
  loadSlotResultsStripForAdmin("sessionsSlotResultsBar", date);
  const res = await fetch("/api/sessions/raw?date=" + (date || ""), { headers: getAuthHeaders() });
  if (res.status === 401) return logout();
  const sessions = await res.json();
  const tbody = document.getElementById("sessionsTable");
  if (!sessions.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty">No sessions found</td></tr>`;
    return;
  }
  tbody.innerHTML = sessions
    .map((s) => {
      const statusClass = "badge badge-" + s.status;
      const statusLabel = s.status.replace("_", " ");
      const downloadBtn =
        canDownloadExcel() && s.status === "excel_ready" && s.excel_path
          ? `<button class="btn btn-success btn-sm" onclick="downloadExcel(${s.id})" title="Download Bot Excel"><i class="fa-solid fa-download"></i> Bot Excel</button>`
          : s.status === "excel_ready"
            ? `<span class="badge badge-excel_ready">Ready</span>`
            : "";
      const billingBtns =
        typeof renderSessionBillingActionsHtml === "function"
          ? renderSessionBillingActionsHtml(s, { role: userRole || "admin", dateStr: date })
          : "";
      return `<tr>
        <td>#${s.id}</td>
        <td><strong>${escapeHtml(s.group_code)}</strong></td>
        <td>${escapeHtml(s.slot)}</td>
        <td><span class="${statusClass}">${escapeHtml(statusLabel)}</span></td>
        <td>${s.message_count}</td>
        <td>${escapeHtml(s.owner_phone || "-")}</td>
        <td>${escapeHtml(String(s.session_date || "").slice(0, 10))}</td>
        <td><div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">${downloadBtn}${billingBtns || (!downloadBtn ? "-" : "")}</div></td>
      </tr>`;
    })
    .join("");
}

function downloadExcel(sessionId) {
  const token = localStorage.getItem("authToken") || "";
  window.open(`/api/download/${sessionId}?token=${encodeURIComponent(token)}`, "_blank");
}

function downloadGroupReport(code) {
  const token = localStorage.getItem("authToken") || "";
  window.open(`/api/report/group/${encodeURIComponent(code)}?token=${encodeURIComponent(token)}`, "_blank");
}

function downloadMasterReport() {
  const date = document.getElementById("sessionDate").value;
  if (!date) return showToast("Please select a date first", "error");
  const token = localStorage.getItem("authToken") || "";
  window.open(`/api/report/date/${date}?token=${encodeURIComponent(token)}`, "_blank");
}

async function loadAdminIdentity() {
  const usernameInput = document.getElementById("adminUsernameSetting");
  const phoneInput = document.getElementById("adminPhoneSetting");
  if (!usernameInput || !phoneInput) return;
  const res = await fetch("/api/settings/identity", { headers: getAuthHeaders() });
  if (!res.ok) return;
  const data = await res.json();
  usernameInput.value = data.username || "admin";
  phoneInput.value = data.phone || "";
}

async function saveAdminIdentity() {
  const username = (document.getElementById("adminUsernameSetting").value || "").trim();
  const phone = (document.getElementById("adminPhoneSetting").value || "").trim();
  const res = await fetch("/api/settings/identity", {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ username, phone }),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to save login details", "error");
  localStorage.setItem("username", data.username || username);
  showToast("Admin login details saved");
  await loadAdminIdentity();
}

async function changePassword() {
  const currentPassword = document.getElementById("currentPassword").value;
  const newPassword = document.getElementById("newPassword").value;
  const confirmPassword = document.getElementById("confirmPassword").value;
  if (!currentPassword || !newPassword || !confirmPassword) {
    return showToast("Please fill all password fields", "error");
  }
  if (newPassword !== confirmPassword) return showToast("Passwords do not match", "error");

  const res = await fetch("/api/settings/password", {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to change password", "error");
  localStorage.setItem("authToken", data.token);
  showToast("Password changed");
  document.getElementById("currentPassword").value = "";
  document.getElementById("newPassword").value = "";
  document.getElementById("confirmPassword").value = "";
}

async function changeAgentPassword() {
  const currentPassword = document.getElementById("agentCurrentPassword").value;
  const newPassword = document.getElementById("agentNewPassword").value;
  const confirmPassword = document.getElementById("agentConfirmPassword").value;
  if (!currentPassword || !newPassword || !confirmPassword) {
    return showToast("Please fill all password fields", "error");
  }
  if (newPassword !== confirmPassword) return showToast("Passwords do not match", "error");

  const res = await fetch("/api/agent/change-password", {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Failed to change password", "error");
  localStorage.setItem("authToken", data.token);
  showToast("Agent password changed");
  document.getElementById("agentCurrentPassword").value = "";
  document.getElementById("agentNewPassword").value = "";
  document.getElementById("agentConfirmPassword").value = "";
}

function showResetModal() {
  if (
    confirm(
      "⚠️ WARNING: This will delete ALL groups, sessions, messages, and Excel files.\n\nThis action CANNOT be undone.\n\nAre you absolutely sure?"
    )
  ) {
    doReset();
  }
}

async function doReset() {
  const res = await fetch("/api/settings/reset", { method: "POST", headers: getAuthHeaders() });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Reset failed", "error");
  showToast("Application reset successfully");
  await loadDashboard();
  if (userRole === "admin") await loadGroupsPage();
  await loadAllSessions();
}

document.getElementById("editModal").addEventListener("click", (e) => {
  if (e.target.id === "editModal") closeModal();
});

// --- Admin-Only Overall KL Report & Rate Settings ---

function fmtKl(val) {
  return typeof formatBillNumber === "function" ? formatBillNumber(val) : String(val ?? 0);
}

function populateKlGroupDropdown() {
  const sel = document.getElementById("klRepGroup");
  if (!sel) return;
  const current = sel.value;
  const codes = (allGroupsData || []).map((g) => g.code).sort();
  sel.innerHTML =
    `<option value="">All Groups</option>` +
    codes.map((c) => `<option value="${escapeHtml(c)}" ${c === current ? "selected" : ""}>${escapeHtml(c)}</option>`).join("");
}

function buildKlSummaryQuery(format = "json") {
  const todayIso = getTodayIndiaIso();
  const from = document.getElementById("klRepFrom")?.value || todayIso;
  const to = document.getElementById("klRepTo")?.value || from;
  const group = document.getElementById("klRepGroup")?.value || "";
  const slot = document.getElementById("klRepSlot")?.value || "";
  const params = new URLSearchParams({ from, to, format });
  if (group) params.set("group", group);
  if (slot) params.set("slot", slot);
  return params.toString();
}

async function loadKlReportPage() {
  if (userRole !== "admin") return;
  populateKlGroupDropdown();
  const res = await fetch(`/api/reports/kl-summary?${buildKlSummaryQuery("json")}`, {
    headers: getAuthHeaders(),
  });
  if (res.status === 401) return logout();
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    return showToast(err.error || "Could not load KL Report", "error");
  }
  const data = await res.json();
  const ov = data.overall || { totalSessions: 0, validatedSessions: 0, qty: 0, tRate: 0, prize: 0, balance: 0, byTicket: [] };

  const sessStatEl = document.getElementById("klStatSessions");
  if (sessStatEl) sessStatEl.textContent = `${ov.validatedSessions ?? 0} / ${ov.totalSessions ?? 0}`;
  document.getElementById("klStatQty").textContent = fmtKl(ov.qty);
  document.getElementById("klStatTRate").textContent = fmtKl(ov.tRate);
  document.getElementById("klStatPrize").textContent = fmtKl(ov.prize);
  const balEl = document.getElementById("klStatBalance");
  balEl.textContent = fmtKl(ov.balance);
  balEl.className = ov.balance > 0 ? "kl-pos" : ov.balance < 0 ? "kl-neg" : "";

  const sessTbody = document.getElementById("klRepBySessionTable");
  if (!data.bySession?.length) {
    sessTbody.innerHTML = `<tr><td colspan="10" class="empty">No uploaded Model Excel sessions in this filter range.</td></tr>`;
  } else {
    sessTbody.innerHTML = data.bySession
      .map((s) => {
        const bCls = s.balance > 0 ? "kl-pos" : s.balance < 0 ? "kl-neg" : "";
        const valBadge =
          s.status === "validated"
            ? `<span class="badge badge-success">Validated (${s.approvedSi}/${s.totalSi})</span>`
            : `<span class="badge badge-warn">In Progress (${s.approvedSi}/${s.totalSi})</span>`;
        return `<tr>
          <td>${escapeHtml(s.date)}</td>
          <td>${escapeHtml(s.slot)}</td>
          <td><strong>${escapeHtml(s.groupCode)}</strong></td>
          <td>${s.result4d ? `<code>${escapeHtml(s.result4d)}</code>` : `<span class="muted">Pending</span>`}</td>
          <td>${valBadge}</td>
          <td class="kl-col-num">${fmtKl(s.qty)}</td>
          <td class="kl-col-num">${fmtKl(s.tRate)}</td>
          <td class="kl-col-num">${fmtKl(s.prize)}</td>
          <td class="kl-col-num ${bCls}">${fmtKl(s.balance)}</td>
          <td>
            <button type="button" class="btn btn-outline btn-sm" data-bill-action="${s.status === "validated" ? "final-bill" : "validate"}" data-session-id="${s.sessionId}">
              ${s.status === "validated" ? '<i class="fa-solid fa-receipt"></i> Bill' : '<i class="fa-solid fa-list-check"></i> Validate'}
            </button>
          </td>
        </tr>`;
      })
      .join("");
  }

  const slotTbody = document.getElementById("klRepBySlotTable");
  if (!data.bySlot?.length) {
    slotTbody.innerHTML = `<tr><td colspan="8" class="empty">No slot totals in range.</td></tr>`;
  } else {
    slotTbody.innerHTML = data.bySlot
      .map((sl) => {
        const bCls = sl.balance > 0 ? "kl-pos" : sl.balance < 0 ? "kl-neg" : "";
        return `<tr>
          <td>${escapeHtml(sl.date)}</td>
          <td><strong>${escapeHtml(sl.slot)}</strong></td>
          <td>${sl.result4d ? `<code>${escapeHtml(sl.result4d)}</code>` : "-"}</td>
          <td>${sl.sessionCount}</td>
          <td class="kl-col-num">${fmtKl(sl.qty)}</td>
          <td class="kl-col-num">${fmtKl(sl.tRate)}</td>
          <td class="kl-col-num">${fmtKl(sl.prize)}</td>
          <td class="kl-col-num ${bCls}">${fmtKl(sl.balance)}</td>
        </tr>`;
      })
      .join("");
  }

  const tktTbody = document.getElementById("klRepByTicketTable");
  if (!ov.byTicket?.length) {
    tktTbody.innerHTML = `<tr><td colspan="6" class="empty">No ticket rows.</td></tr>`;
  } else {
    tktTbody.innerHTML = ov.byTicket
      .map((t) => {
        const bCls = t.balance > 0 ? "kl-pos" : t.balance < 0 ? "kl-neg" : "";
        const zCls = t.qty === 0 && t.prize === 0 ? "kl-row-zero" : "";
        return `<tr class="${zCls}">
          <td><strong>${escapeHtml(t.ticket)}</strong></td>
          <td class="kl-col-num">${typeof t.rate === "string" ? escapeHtml(t.rate) : fmtKl(t.rate)}</td>
          <td class="kl-col-num">${fmtKl(t.qty)}</td>
          <td class="kl-col-num">${fmtKl(t.tRate)}</td>
          <td class="kl-col-num">${fmtKl(t.prize)}</td>
          <td class="kl-col-num ${bCls}">${fmtKl(t.balance)}</td>
        </tr>`;
      })
      .join("");
  }
}

async function exportKlReport(format) {
  try {
    const res = await fetch(`/api/reports/kl-summary?${buildKlSummaryQuery(format)}`, {
      headers: { "x-auth-token": localStorage.getItem("authToken") || "" },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return showToast(err.error || "Export failed", "error");
    }
    const disp = res.headers.get("content-disposition") || "";
    const m = disp.match(/filename="?([^";]+)"?/i);
    const fname = m ? m[1] : format === "edited-jsonl" ? "Edited_Output.jsonl" : "KL_Summary.xlsx";
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  } catch (err) {
    showToast(err.message || "Export failed", "error");
  }
}

async function loadRatesSettings() {
  const grid = document.getElementById("ratesSettingsGrid");
  if (!grid || userRole !== "admin") return;
  const res = await fetch("/api/settings/rates", { headers: getAuthHeaders() });
  if (!res.ok) return;
  const data = await res.json();
  const rates = data.defaultConfig?.rates || {};
  const keys = data.ticketKeys || Object.keys(rates);
  grid.innerHTML = keys
    .map(
      (k) => `
      <div class="form-group">
        <label>${escapeHtml(k)}</label>
        <input type="number" step="any" min="0" class="input input-sm js-rate-inp" data-ticket="${escapeHtml(k)}" value="${escapeHtml(rates[k] ?? 0)}">
      </div>`
    )
    .join("");
}

async function saveRatesSettings() {
  const inputs = document.querySelectorAll("#ratesSettingsGrid .js-rate-inp");
  const rates = {};
  inputs.forEach((inp) => {
    rates[inp.dataset.ticket] = Number(inp.value);
  });
  const res = await fetch("/api/settings/rates", {
    method: "PUT",
    headers: getAuthHeaders(),
    body: JSON.stringify({ rates }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return showToast(data.error || "Failed to save rates", "error");
  showToast("Organization ticket rates saved!");
}

