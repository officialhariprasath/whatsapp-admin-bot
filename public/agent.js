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
    .replace(/"/g, "&quot;");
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
  document.getElementById("agentWho").textContent = me.username || me.phone || "Agent";
  return true;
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
                  )} · ${escapeHtml(o.message_count || 0)} msgs</div>`
              )
              .join("")}</details>`
          : "";
      return `<tr>
        <td>${escapeHtml(r.group_code)}${extra}</td>
        <td>${escapeHtml(r.status || "idle")}</td>
        <td>${escapeHtml(r.slot || "—")}</td>
        <td>${escapeHtml(r.message_count || 0)}</td>
        <td><button class="btn btn-secondary btn-sm" onclick="openGroupStats('${escapeHtml(r.group_code)}')">Stats</button></td>
      </tr>`;
    })
    .join("");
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
      <td>${escapeHtml(g.code)}</td>
      <td>${escapeHtml((g.times || []).join(", ") || "—")}</td>
      <td>${escapeHtml(stats.totalSessions ?? 0)}</td>
      <td>${escapeHtml(stats.totalMessages ?? 0)}</td>
      <td><button class="btn btn-secondary btn-sm" onclick="openGroupStats('${escapeHtml(g.code)}')">View stats</button></td>
    </tr>`);
  }
  tbody.innerHTML = html.join("");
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
  tbody.innerHTML = rows
    .map(
      (s) => `<tr>
        <td>${s.id}</td>
        <td>${escapeHtml(s.group_code)}</td>
        <td>${escapeHtml(s.slot)}</td>
        <td>${escapeHtml(s.status)}</td>
        <td>${escapeHtml(s.message_count || 0)}</td>
        <td>${
          s.status === "excel_ready" || s.excel_path
            ? `<span class="badge badge-excel_ready">Excel ready</span>`
            : "—"
        }</td>
      </tr>`
    )
    .join("");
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
  const jobs = [];
  if (isTabActive("dashboard")) jobs.push(loadDashboard());
  if (isTabActive("groups")) jobs.push(loadGroups());
  if (isTabActive("stats")) jobs.push(loadGroupStats());
  if (isTabActive("sessions")) jobs.push(loadSessions());
  await Promise.all(jobs);
}

connectLiveUpdates(refreshVisibleView);

document.addEventListener("DOMContentLoaded", async () => {
  const ok = await ensureAgent();
  if (!ok) return;
  const today = new Date().toISOString().split("T")[0];
  document.getElementById("statsDate").value = today;
  document.getElementById("sessionDate").value = today;
  setPageChrome("dashboard");
  await loadDashboard();
  await loadGroups();
  await loadSessions();
  hideAppSplash();
});
