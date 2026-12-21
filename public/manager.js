let managersCanEditGroups = false;
let groupSlotDetailCode = null;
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
  managersCanEditGroups = Boolean(me.managers_can_edit_groups);
  document.getElementById("managerWho").textContent = me.username || me.phone || "Manager";
  const help = document.getElementById("managerPermsHelp");
  if (help) {
    help.textContent = managersCanEditGroups
      ? "You can download Excel, upload bills, and edit times/agents on your assigned groups."
      : "You can download Excel and upload bills for assigned groups. Group editing is off unless an admin enables it in Settings.";
  }
  return true;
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
  if (!res || !res.ok) return;
  const data = await res.json();
  el.innerHTML = renderSlotResultsBarHtml(d, ["1PM", "3PM", "6PM", "8PM"], data.results || [], { canEdit: true });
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
  const res = await api("/api/groups");
  if (!res) return;
  const groups = await res.json();
  const wrap = document.getElementById("managerGroupsCards");
  if (!groups.length) {
    wrap.innerHTML = `<div class="empty-state"><p>No groups assigned yet. Ask an admin.</p></div>`;
    return;
  }
  wrap.innerHTML = groups
    .map((g) => {
      const code = escapeHtml(g.code);
      const times = escapeHtml((g.times || []).join(", ") || "—");
      const timesCsv = escapeHtml((g.times || []).join(","));
      const agentsCsv = escapeHtml((g.agent_ids || []).join(","));
      const editBtn = managersCanEditGroups
        ? `<button type="button" class="btn btn-secondary btn-sm" data-mgr-edit="${code}" data-times="${timesCsv}" data-agents="${agentsCsv}"><i class="fa-solid fa-pen"></i> Edit</button>`
        : "";
      return `<article class="entity-card entity-card--group" role="button" tabindex="0" data-mgr-open="${code}">
        <div class="entity-card-top"><h3>${code}</h3></div>
        <p class="entity-card-times"><i class="fa-solid fa-clock"></i> ${times}</p>
        <div class="entity-card-actions">
          <button type="button" class="btn btn-primary btn-sm" data-mgr-open="${code}"><i class="fa-solid fa-clock"></i> Slots</button>
          ${editBtn}
        </div>
      </article>`;
    })
    .join("");
  if (!wrap._mgrDelegated) {
    wrap._mgrDelegated = true;
    wrap.addEventListener("click", (e) => {
      const editBtnEl = e.target.closest("[data-mgr-edit]");
      if (editBtnEl) {
        e.stopPropagation();
        openEditGroup(
          editBtnEl.getAttribute("data-mgr-edit") || "",
          editBtnEl.getAttribute("data-times") || "",
          editBtnEl.getAttribute("data-agents") || ""
        );
        return;
      }
      const openEl = e.target.closest("[data-mgr-open]");
      if (openEl) {
        e.stopPropagation();
        openGroupSlots(openEl.getAttribute("data-mgr-open") || "");
      }
    });
  }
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
      const excel =
        s.status === "excel_ready" && s.excel_path
          ? `<button class="btn btn-success btn-sm" onclick="downloadExcel(${s.id})" title="Download Bot Excel"><i class="fa-solid fa-download"></i> Bot Excel</button>`
          : s.status === "excel_ready"
            ? `<span class="badge badge-excel_ready">Ready</span>`
            : "";
      const billingBtns =
        typeof renderSessionBillingActionsHtml === "function"
          ? renderSessionBillingActionsHtml(s, { role: "manager", dateStr: date })
          : "";
      return `<tr>
        <td>${s.id}</td>
        <td>${escapeHtml(s.group_code)}</td>
        <td>${escapeHtml(s.slot)}</td>
        <td>${escapeHtml(s.status)}</td>
        <td>${escapeHtml(s.message_count || 0)}</td>
        <td><div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">${excel}${billingBtns || (!excel ? "—" : "")}</div></td>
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
  groupSlotDetailCode = String(code).toUpperCase();
  document.getElementById("mainTabsBundle").hidden = true;
  const page = document.getElementById("page-group-slots");
  page.hidden = false;
  const dateInput = document.getElementById("groupSlotPageDate");
  if (dateInput && !dateInput.value) dateInput.value = getTodayIndiaIso();
  setPageChrome("groups");
  document.getElementById("pageTitle").textContent = `${groupSlotDetailCode} · slots`;
  reloadGroupSlotsPage();
}

function closeGroupSlotsPage(opts = {}) {
  groupSlotDetailCode = null;
  document.getElementById("page-group-slots").hidden = true;
  document.getElementById("mainTabsBundle").hidden = false;
  if (!opts.skipChrome) setPageChrome("groups");
}

async function reloadGroupSlotsPage() {
  if (!groupSlotDetailCode) return;
  const date = document.getElementById("groupSlotPageDate")?.value || "";
  const cards = document.getElementById("groupSlotCards");
  cards.innerHTML = `<p class="empty" style="grid-column:1/-1;text-align:center;padding:24px;">Loading…</p>`;
  const res = await api(
    `/api/dashboard/groups/${encodeURIComponent(groupSlotDetailCode)}/slot-detail?date=${encodeURIComponent(date)}`
  );
  if (!res || !res.ok) {
    cards.innerHTML = `<p class="empty" style="grid-column:1/-1;text-align:center;padding:24px;">Failed to load.</p>`;
    return;
  }
  const data = await res.json();
  document.getElementById("groupSlotPageTitle").textContent = `${data.code} · time slots · ${data.date}`;
  loadSlotResultsStrip("groupSlotsResultsBar", data.date);
  renderGroupSlotCards(data);
}

function renderGroupSlotCards(data) {
  const cards = document.getElementById("groupSlotCards");
  const slots = data.slots || [];
  const dateLabel = escapeHtml(data.date || "");
  if (!slots.length) {
    cards.innerHTML = `<p class="empty" style="grid-column:1/-1;text-align:center;padding:24px;">No time slots configured.</p>`;
    return;
  }
  cards.innerHTML = slots
    .map(({ slot, session }) => {
      const slotEsc = escapeHtml(slot);
      if (!session) {
        return `<article class="slot-card">
          <h4><span>${slotEsc}</span><span class="badge badge-idle">Idle</span></h4>
          <p class="slot-card-meta">No session on ${dateLabel}.</p>
        </article>`;
      }
      const statusLabel = escapeHtml(String(session.status).replace(/_/g, " "));
      const excelBtn =
        session.status === "excel_ready" && session.has_excel
          ? `<button type="button" class="btn btn-success btn-sm" onclick="downloadExcel(${session.id})"><i class="fa-solid fa-download"></i> Bot Excel</button>`
          : session.status === "excel_ready"
            ? `<span class="badge badge-excel_ready">Excel ready</span>`
            : "";
      const inAppBilling =
        typeof renderSessionBillingActionsHtml === "function"
          ? renderSessionBillingActionsHtml({ ...session, slot }, { role: "manager", dateStr: data.date })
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
            <button type="button" class="btn btn-danger btn-sm" onclick="removeSessionBill(${session.id})"><i class="fa-solid fa-trash"></i> Remove</button>
          </div>
        </div>`;
      } else {
        billBlock = `
        <details class="slot-bill-block" style="margin-top:8px">
          <summary class="muted small" style="cursor:pointer">Manual bill image fallback</summary>
          <div style="margin-top:8px">
            <button type="button" class="btn btn-secondary btn-sm" onclick="triggerBillUpload(${session.id})"><i class="fa-solid fa-upload"></i> Upload image</button>
          </div>
        </details>`;
      }
      return `<article class="slot-card">
        <h4><span>${slotEsc}</span><span class="badge badge-${session.status}">${statusLabel}</span></h4>
        <div class="slot-card-meta">
          <span><strong>Messages:</strong> ${session.message_count ?? 0}</span>
          <span><strong>Owner:</strong> ${escapeHtml(session.owner_phone || "—")}</span>
          ${session.slot_result ? `<span><strong>Result:</strong> <code>${escapeHtml(session.slot_result)}</code></span>` : ""}
          <span><strong>Started:</strong> ${escapeHtml(formatSessionDateTime(session.created_at))}</span>
        </div>
        <div class="slot-card-actions" style="flex-wrap:wrap;gap:6px">${excelBtn}${inAppBilling}</div>
        ${billBlock}
      </article>`;
    })
    .join("");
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
  reloadGroupSlotsPage();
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
  const times = timesCsv ? timesCsv.split(",") : [];
  const selected = agentCsv ? agentCsv.split(",").filter(Boolean).map(Number) : [];
  document.getElementById("editOldCode").value = code;
  document.getElementById("editCode").value = code;
  document.querySelectorAll("#editCheckboxes input[type=checkbox]").forEach((cb) => {
    cb.checked = times.includes(cb.value);
  });
  const wrap = document.getElementById("editGroupAgentCheckboxes");
  if (!agentsForEdit.length) {
    wrap.innerHTML = `<small style="color:var(--text-muted);">Agent list unavailable (admin assigns agents).</small>`;
  } else {
    wrap.innerHTML = agentsForEdit
      .map(
        (a) =>
          `<label class="checkbox-label"><input type="checkbox" value="${a.id}" ${
            selected.includes(a.id) ? "checked" : ""
          }> ${escapeHtml(a.username || a.phone)}</label>`
      )
      .join("");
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
  const agentIds = [...document.querySelectorAll("#editGroupAgentCheckboxes input[type=checkbox]:checked")]
    .map((c) => Number(c.value))
    .filter((n) => Number.isFinite(n));
  if (!times.length) return showToast("Select at least one time slot", "error");
  const res = await api(`/api/groups/${encodeURIComponent(code)}`, {
    method: "PUT",
    body: JSON.stringify({ newCode: code, times, agentIds }),
  });
  if (!res) return;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return showToast(data.error || "Failed to update", "error");
  showToast("Group updated");
  closeEditModal();
  await loadGroups();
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
  const slotsPage = document.getElementById("page-group-slots");
  if (groupSlotDetailCode && slotsPage && !slotsPage.hidden) {
    await reloadGroupSlotsPage();
    return;
  }
  const jobs = [];
  if (isTabActive("dashboard")) jobs.push(loadDashboard());
  if (isTabActive("groups")) jobs.push(loadGroups());
  if (isTabActive("sessions")) jobs.push(loadSessions());
  await Promise.all(jobs);
}

connectLiveUpdates(refreshVisibleView);

document.addEventListener("DOMContentLoaded", async () => {
  const ok = await ensureManager();
  if (!ok) return;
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
      reloadGroupSlotsPage();
    });
  }

  const agentsRes = await api("/api/agents");
  if (agentsRes?.ok) agentsForEdit = await agentsRes.json();

  await loadDashboard();
  await loadGroups();
  await loadSessions();
  hideAppSplash();
});
