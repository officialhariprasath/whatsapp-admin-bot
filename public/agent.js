let agentPerms = {};
let agentGroupCode = null;
let agentBillUploadSessionId = null;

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
  localStorage.removeItem("agentId");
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
    dashboard: { title: "Dashboard", greeting: "Your assigned work today" },
    groups: { title: "My Groups", greeting: "Groups an admin assigned to you" },
    stats: { title: "Group stats", greeting: "Per-group totals for a date" },
    sessions: { title: "Sessions", greeting: "Session history for your groups" },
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
  if (agentGroupCode) {
    if (!confirmLeaveGroupRates()) return;
    closeAgentGroupPage();
  }
  document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
  document.querySelectorAll(".sidebar nav a").forEach((a) => a.classList.remove("active"));
  document.getElementById("tab-" + tabName).classList.add("active");
  if (el) el.classList.add("active");
  setPageChrome(tabName);
  closeSidebar();
  if (tabName === "stats") loadGroupStats();
  if (tabName === "groups") loadGroups();
  if (tabName === "sessions") loadSessions();
}

function switchSettingsPanel(panel, btn) {
  document.querySelectorAll(".settings-panel").forEach((p) => p.classList.remove("active"));
  document.querySelectorAll(".settings-subnav-btn").forEach((b) => b.classList.remove("active"));
  document.getElementById("settings-panel-" + panel)?.classList.add("active");
  if (btn) btn.classList.add("active");
}

async function api(path) {
  const res = await fetch(path, { headers: getAuthHeaders() });
  if (res.status === 401) {
    logout();
    return null;
  }
  return res;
}

async function ensureAgent() {
  if (!localStorage.getItem("authToken")) {
    window.location.href = "/login.html";
    return false;
  }
  const res = await api("/api/me");
  if (!res) return false;
  const me = await res.json();
  if (me.role !== "agent") {
    window.location.href = "/";
    return false;
  }
  applyAgentPermissions(me);
  document.getElementById("agentWho").textContent = me.username || me.phone || "Agent";
  return true;
}

function applyAgentPermissions(me) {
  agentPerms = me.permissions || {};
  if (typeof setBillingPermissions === "function") setBillingPermissions("agent", agentPerms);
}

async function refreshAgentPermissions() {
  const res = await api("/api/me");
  if (!res || !res.ok) return;
  applyAgentPermissions(await res.json());
}

/** Billing buttons plus the extra actions an admin granted to agents (Bot Excel, manual bill upload). */
function agentSessionActionsHtml(s, dateStr = getTodayIndiaIso()) {
  const sid = s.id ?? s.session_id;
  const parts = [];
  if (sid && agentPerms.excel_download && s.status === "excel_ready" && (s.has_excel || s.excel_path)) {
    parts.push(
      `<button type="button" class="btn btn-success btn-sm" onclick="downloadAgentExcel(${Number(sid)})" title="Download Bot Excel"><i class="fa-solid fa-download"></i> Bot Excel</button>`
    );
  }
  if (typeof renderSessionBillingActionsHtml === "function") {
    parts.push(renderSessionBillingActionsHtml(s, { role: "agent", dateStr, perms: agentPerms }));
  }
  const isActive = ["started", "receiving", "idle"].includes(s.status);
  if (sid && agentPerms.bill_upload && !isActive) {
    const hasBill = Boolean(s.has_bill || s.bill_image_path);
    parts.push(
      `<button type="button" class="btn btn-secondary btn-sm" onclick="triggerAgentBillUpload(${Number(sid)})"><i class="fa-solid fa-upload"></i> ${hasBill ? "Replace" : "Upload"} bill image</button>`
    );
    if (hasBill) {
      parts.push(
        `<button type="button" class="btn btn-danger btn-sm" onclick="removeAgentBill(${Number(sid)})"><i class="fa-solid fa-trash"></i> Remove bill</button>`
      );
    }
  }
  return parts.filter(Boolean).join("");
}

function agentDailyBillHtml(code, dateStr, sessions) {
  return typeof renderDailyBillButtonHtml === "function"
    ? renderDailyBillButtonHtml(code, dateStr, sessions, { role: "agent", perms: agentPerms, compact: true })
    : "";
}

function downloadAgentExcel(sessionId) {
  const token = localStorage.getItem("authToken") || "";
  window.open(`/api/download/${sessionId}?token=${encodeURIComponent(token)}`, "_blank");
}

function triggerAgentBillUpload(sessionId) {
  agentBillUploadSessionId = sessionId;
  let input = document.getElementById("agentBillUploadInput");
  if (!input) {
    input = document.createElement("input");
    input.type = "file";
    input.id = "agentBillUploadInput";
    input.accept = "image/jpeg,image/png,image/gif,image/webp";
    input.hidden = true;
    input.addEventListener("change", uploadAgentBill);
    document.body.appendChild(input);
  }
  input.value = "";
  input.click();
}

async function uploadAgentBill(e) {
  const file = e.target.files?.[0];
  const sessionId = agentBillUploadSessionId;
  agentBillUploadSessionId = null;
  if (!file || !sessionId) return;
  const fd = new FormData();
  fd.append("bill", file);
  const res = await fetch(`/api/sessions/${sessionId}/bill`, {
    method: "POST",
    headers: { "x-auth-token": localStorage.getItem("authToken") || "" },
    body: fd,
  });
  if (res.status === 401) return logout();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return showToast(data.error || "Upload failed", "error");
  showToast("Bill image uploaded");
  refreshVisibleView();
}

async function removeAgentBill(sessionId) {
  if (!confirm("Remove this bill image?")) return;
  const res = await fetch(`/api/sessions/${sessionId}/bill`, { method: "DELETE", headers: getAuthHeaders() });
  if (res.status === 401) return logout();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return showToast(data.error || "Failed to remove bill", "error");
  showToast("Bill removed");
  refreshVisibleView();
}

async function loadDashboard() {
  const statsRes = await api("/api/dashboard/stats");
  const sessionsRes = await api("/api/dashboard/sessions");
  if (!statsRes || !sessionsRes) return;
  const stats = await statsRes.json();
  const rows = await sessionsRes.json();
  document.getElementById("statGroups").textContent = stats.totalGroups ?? 0;
  document.getElementById("statActive").textContent = stats.activeSessions ?? 0;
  document.getElementById("statEnded").textContent = stats.endedToday ?? 0;
  document.getElementById("statMessages").textContent = stats.totalMessagesToday ?? 0;
  const tbody = document.getElementById("dashboardTable");
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">No assigned groups yet.</td></tr>';
    return;
  }
  tbody.innerHTML = rows
    .map((r) => {
      const others = Array.isArray(r.other_sessions) ? r.other_sessions : [];
      const extra =
        others.length > 0
          ? `<details class="agent-other-sessions"><summary>+${others.length} other today</summary>${others
              .map(
                (o) =>
                  `<div class="agent-other-session">${escapeHtml(o.slot || "—")} · ${escapeHtml(
                    o.status || "idle"
                  )} · ${escapeHtml(o.message_count || 0)} msgs ${agentSessionActionsHtml(o)}</div>`
              )
              .join("")}</details>`
          : "";
      const billActions = agentSessionActionsHtml(r);
      const dayBtn = agentDailyBillHtml(r.group_code, getTodayIndiaIso(), [r, ...others]);
      return `<tr>
        <td>${escapeHtml(r.group_code)}${extra}</td>
        <td>${escapeHtml(r.status || "idle")}</td>
        <td>${escapeHtml(r.slot || "—")}</td>
        <td>${escapeHtml(r.message_count || 0)}</td>
        <td>
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
            <button class="btn btn-secondary btn-sm" data-agt-stats="${escapeHtml(r.group_code)}">Stats</button>
            ${billActions}
            ${dayBtn}
          </div>
        </td>
      </tr>`;
    })
    .join("");
  if (!tbody._agtStatsDelegated) {
    tbody._agtStatsDelegated = true;
    tbody.addEventListener("click", (e) => {
      const b = e.target.closest("[data-agt-stats]");
      if (b) openGroupStats(b.getAttribute("data-agt-stats") || "");
    });
  }
}

async function loadGroups() {
  const groupsRes = await api("/api/groups");
  if (!groupsRes) return;
  const groups = await groupsRes.json();
  const tbody = document.getElementById("groupsTable");
  if (!groups.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">No groups assigned yet. Ask an admin.</td></tr>';
    return;
  }
  const html = [];
  for (const g of groups) {
    const statsRes = await api(`/api/dashboard/groups/${encodeURIComponent(g.code)}/stats`);
    const stats = statsRes && statsRes.ok ? await statsRes.json() : {};
    html.push(`<tr>
      <td>${agentPerms.edit_group_rates
        ? `<button type="button" class="btn btn-link" data-agt-open="${escapeHtml(g.code)}" data-times="${escapeHtml((g.times || []).join(", "))}"><strong>${escapeHtml(g.code)}</strong></button>`
        : escapeHtml(g.code)}</td>
      <td>${escapeHtml((g.times || []).join(", ") || "—")}</td>
      <td>${escapeHtml(stats.totalSessions ?? 0)}</td>
      <td>${escapeHtml(stats.totalMessages ?? 0)}</td>
      <td><button class="btn btn-secondary btn-sm" data-agt-stats="${escapeHtml(g.code)}">View stats</button></td>
    </tr>`);
  }
  tbody.innerHTML = html.join("");
  if (!tbody._agtStatsDelegated) {
    tbody._agtStatsDelegated = true;
    tbody.addEventListener("click", (e) => {
      const r = e.target.closest("[data-agt-open]");
      if (r) return openAgentGroupPage(r.getAttribute("data-agt-open") || "", r.getAttribute("data-times") || "");
      const b = e.target.closest("[data-agt-stats]");
      if (b) openGroupStats(b.getAttribute("data-agt-stats") || "");
    });
  }
}

function openAgentGroupPage(code, times) {
  closeAgentGroupPage();
  agentGroupCode = code;
  const page = document.createElement("div");
  page.id = "page-agent-group";
  page.className = "app-subpage";
  page.innerHTML = `
    <div class="card"><div class="card-header"><h3><i class="fa-solid fa-sliders"></i> Rates &amp; prizes</h3></div>
      <div class="card-body"><p class="agents-settings-help">Values you don't change here follow the organisation default. Bills already generated keep their old values.</p>
      <div id="groupPageRatesBody"></div></div></div>`;
  const back = document.createElement("button");
  back.type = "button";
  back.className = "icon-btn";
  back.id = "agentGroupBack";
  back.title = "Back to groups";
  back.setAttribute("aria-label", "Back to groups");
  back.innerHTML = '<i class="fa-solid fa-arrow-left" aria-hidden="true"></i>';
  back.onclick = () => { if (confirmLeaveGroupRates()) closeAgentGroupPage(); };
  document.getElementById("pageTitle").parentElement.before(back);
  document.querySelector("main.main").appendChild(page);
  document.body.classList.add("rates-page-open");
  document.getElementById("pageTitle").textContent = code;
  document.getElementById("pageGreeting").textContent = `Time slots: ${times || "—"}`;
  mountGroupRates(page.querySelector("#groupPageRatesBody"), code);
}

function closeAgentGroupPage() {
  if (!agentGroupCode) return;
  agentGroupCode = null;
  unmountGroupRates();
  document.getElementById("page-agent-group")?.remove();
  document.getElementById("agentGroupBack")?.remove();
  document.body.classList.remove("rates-page-open");
  setPageChrome("groups");
}

async function loadGroupStats() {
  const date = document.getElementById("statsDate").value;
  const groupsRes = await api("/api/groups");
  if (!groupsRes) return;
  const groups = await groupsRes.json();
  const wrap = document.getElementById("groupStatsCards");
  if (!groups.length) {
    wrap.innerHTML = '<p class="empty">No assigned groups.</p>';
    return;
  }
  const cards = [];
  for (const g of groups) {
    const statsRes = await api(
      `/api/dashboard/groups/${encodeURIComponent(g.code)}/stats?date=${encodeURIComponent(date)}`
    );
    if (!statsRes || !statsRes.ok) continue;
    const s = await statsRes.json();
    cards.push(`<div class="stat-card">
      <div class="stat-info">
        <h3>${escapeHtml(g.code)}</h3>
        <p>Sessions: ${s.totalSessions} · Active: ${s.activeSessions}</p>
        <p>Excel ready: ${s.excelReady} · Messages: ${s.totalMessages}</p>
        <p>Slots: ${escapeHtml((s.times || []).join(", ") || "—")}</p>
      </div>
    </div>`);
  }
  wrap.innerHTML = cards.join("") || '<p class="empty">No stats for this date.</p>';
}

function openGroupStats(code) {
  const link = [...document.querySelectorAll(".sidebar nav a")].find((a) =>
    a.textContent.includes("Group stats")
  );
  switchTab("stats", link);
  const cards = [...document.querySelectorAll("#groupStatsCards .stat-card")];
  const match = cards.find((card) => card.textContent.includes(code));
  if (match) match.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function loadSessions() {
  const date = document.getElementById("sessionDate").value;
  const res = await api(`/api/sessions/raw?date=${encodeURIComponent(date)}`);
  if (!res) return;
  const rows = await res.json();
  const tbody = document.getElementById("sessionsTable");
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty">No sessions for this date.</td></tr>';
    return;
  }
  // One full day button per group, on its first row.
  const seen = new Set();
  tbody.innerHTML = rows
    .map((s) => {
      const first = !seen.has(s.group_code);
      seen.add(s.group_code);
      const billBtns = agentSessionActionsHtml(s, date) +
        (first ? agentDailyBillHtml(s.group_code, date, rows.filter((o) => o.group_code === s.group_code)) : "");
      const fallback =
        s.status === "excel_ready" || s.excel_path
          ? `<span class="badge badge-excel_ready">Excel ready</span>`
          : "—";
      return `<tr>
        <td>${s.id}</td>
        <td>${escapeHtml(s.group_code)}</td>
        <td>${escapeHtml(s.slot)}</td>
        <td>${escapeHtml(s.status)}</td>
        <td>${escapeHtml(s.message_count || 0)}</td>
        <td>${billBtns || fallback}</td>
      </tr>`;
    })
    .join("");
}

function openAgentBillPreview(sessionId) {
  const token = localStorage.getItem("authToken") || "";
  const img = document.getElementById("billPreviewImg");
  const modal = document.getElementById("billPreviewModal");
  if (!img || !modal) return;
  img.src = `/api/sessions/${sessionId}/bill/view?token=${encodeURIComponent(token)}`;
  modal.classList.add("show");
}

function closeAgentBillPreview() {
  const modal = document.getElementById("billPreviewModal");
  const img = document.getElementById("billPreviewImg");
  if (modal) modal.classList.remove("show");
  if (img) img.removeAttribute("src");
}

function downloadAgentLegacyBill(sessionId) {
  const token = localStorage.getItem("authToken") || "";
  window.open(`/api/sessions/${sessionId}/bill/file?token=${encodeURIComponent(token)}`, "_blank");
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
  showToast("Password changed");
}

function isTabActive(name) {
  return Boolean(document.getElementById("tab-" + name)?.classList.contains("active"));
}

/** Live update: reload only what is on screen right now. */
async function refreshVisibleView() {
  await refreshAgentPermissions();
  if (agentGroupCode && !agentPerms.edit_group_rates) closeAgentGroupPage();
  const jobs = [];
  if (isTabActive("dashboard")) jobs.push(loadDashboard());
  if (isTabActive("groups")) jobs.push(loadGroups());
  if (isTabActive("stats")) jobs.push(loadGroupStats());
  if (isTabActive("sessions")) jobs.push(loadSessions());
  await Promise.all(jobs);
}

connectLiveUpdates(() => {
  if (typeof refreshCreditAlerts === "function") refreshCreditAlerts();
  return refreshVisibleView();
});

document.addEventListener("DOMContentLoaded", async () => {
  const ok = await ensureAgent();
  if (!ok) return;
  if (typeof startCreditAlerts === "function") startCreditAlerts({ staff: true });
  if (typeof bindBillingActionDelegation === "function") {
    bindBillingActionDelegation({
      showToast,
      onRefresh: refreshVisibleView,
      onLegacyBillView: openAgentBillPreview,
      onLegacyBillDownload: downloadAgentLegacyBill,
    });
  }
  const today = getTodayIndiaIso();
  document.getElementById("statsDate").value = today;
  document.getElementById("sessionDate").value = today;
  setPageChrome("dashboard");
  await loadDashboard();
  await loadGroups();
  await loadSessions();
  hideAppSplash();
});
