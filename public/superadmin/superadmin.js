let orgsData = [];
let plansData = [];
let chartPlatformSeries = null;
let chartOrgUsage = null;

const TAB_META = {
  overview: { title: "Overview", greeting: "Platform-wide usage across every customer" },
  orgs: { title: "Organizations", greeting: "Customer accounts and their admin panels" },
  plans: { title: "Plans & pricing", greeting: "Packages shown to customers" },
};

function saToken() {
  return localStorage.getItem("superadminToken") || "";
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmt(n) {
  return Number(n || 0).toLocaleString("en-IN");
}

function fmtMoney(amount, currency) {
  try {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: currency || "INR",
      maximumFractionDigits: 0,
    }).format(Number(amount || 0));
  } catch {
    return `${currency || ""} ${fmt(amount)}`;
  }
}

function showToast(message, type = "success") {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.className = "toast " + type + " show";
  setTimeout(() => toast.classList.remove("show"), 3000);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "x-superadmin-token": saToken(),
      ...(options.headers || {}),
    },
  });
  if (res.status === 401) {
    localStorage.removeItem("superadminToken");
    window.location.replace("/superadmin/login");
    return null;
  }
  return res;
}

async function logout() {
  await api("/api/superadmin/logout", { method: "POST" }).catch(() => {});
  localStorage.removeItem("superadminToken");
  localStorage.removeItem("superadminUser");
  window.location.replace("/superadmin/login");
}

function toggleSidebar() {
  document.body.classList.toggle("mobile-sidebar-open");
}

function closeSidebar() {
  document.body.classList.remove("mobile-sidebar-open");
}

let currentTab = "overview";

function switchTab(tab, el) {
  currentTab = tab;
  document.querySelectorAll("#mainTabsBundle .tab").forEach((t) => t.classList.remove("active"));
  document.querySelectorAll(".sidebar nav a").forEach((a) => a.classList.remove("active"));
  document.getElementById("tab-" + tab)?.classList.add("active");
  (el || document.querySelector(`.sidebar nav a[data-tab="${tab}"]`))?.classList.add("active");
  const meta = TAB_META[tab];
  document.getElementById("pageTitle").textContent = meta.title;
  document.getElementById("pageGreeting").textContent = meta.greeting;
  closeSidebar();
  refreshCurrent();
  return false;
}

function refreshCurrent() {
  if (currentTab === "overview") loadOverview();
  if (currentTab === "orgs") loadOrgs();
  if (currentTab === "plans") loadPlans();
}

function chartColors() {
  const css = getComputedStyle(document.documentElement);
  return {
    primary: css.getPropertyValue("--primary").trim() || "#2f5bff",
    success: css.getPropertyValue("--success").trim() || "#16a34a",
    warning: css.getPropertyValue("--warning").trim() || "#d97706",
    text: css.getPropertyValue("--text-muted").trim() || "#64748b",
    grid: css.getPropertyValue("--border").trim() || "#e2e8f0",
  };
}

function usageCell(org) {
  if (org.message_limit == null) return `<span class="sa-muted">Unlimited</span>`;
  const pct = Math.min(100, Math.round((org.messages_month / Math.max(org.message_limit, 1)) * 100));
  const level = org.messages_month > org.message_limit ? "over" : pct >= 80 ? "near" : "ok";
  return `<div class="sa-usage sa-usage--${level}" title="${pct}%">
    <span class="sa-usage-bar"><span style="width:${pct}%"></span></span>
    <span class="sa-usage-pct">${pct}%</span>
  </div>`;
}

async function loadOverview() {
  const res = await api("/api/superadmin/overview?days=14");
  if (!res) return;
  const data = await res.json();
  const o = data.overview;
  document.getElementById("ovOrgs").textContent = fmt(o.orgs);
  document.getElementById("ovToday").textContent = fmt(o.messages_today);
  document.getElementById("ovMonth").textContent = fmt(o.messages_month);
  document.getElementById("ovTotal").textContent = fmt(o.messages_total);
  orgsData = data.orgs;
  document.getElementById("ovOverLimit").textContent = data.over_limit_count
    ? `${data.over_limit_count} over limit`
    : "All within limits";

  document.getElementById("usageTable").innerHTML =
    orgsData
      .map(
        (org) => `<tr>
        <td><strong>${escapeHtml(org.name)}</strong></td>
        <td>${org.plan_name ? escapeHtml(org.plan_name) : '<span class="sa-muted">No plan</span>'}</td>
        <td>${fmt(org.messages_month)}</td>
        <td>${org.message_limit == null ? "—" : fmt(org.message_limit)}</td>
        <td>${usageCell(org)}</td>
        <td><button class="btn btn-secondary btn-sm" onclick="openAdmin(${org.id})"><i class="fa-solid fa-right-to-bracket"></i> Open admin</button></td>
      </tr>`
      )
      .join("") || `<tr><td colspan="6" class="empty">No organizations yet</td></tr>`;

  if (typeof Chart === "undefined") return;
  const c = chartColors();
  chartPlatformSeries?.destroy();
  chartPlatformSeries = new Chart(document.getElementById("chartPlatformSeries"), {
    type: "line",
    data: {
      labels: data.series.map((d) => d.date.slice(5)),
      datasets: [
        {
          label: "Messages",
          data: data.series.map((d) => d.messages),
          borderColor: c.primary,
          backgroundColor: c.primary + "22",
          fill: true,
          tension: 0.35,
        },
      ],
    },
    options: chartOptions(c),
  });
  chartOrgUsage?.destroy();
  chartOrgUsage = new Chart(document.getElementById("chartOrgUsage"), {
    type: "bar",
    data: {
      labels: orgsData.map((org) => org.name),
      datasets: [
        {
          label: "Messages this month",
          data: orgsData.map((org) => org.messages_month),
          backgroundColor: orgsData.map((org) =>
            org.message_limit != null && org.messages_month > org.message_limit ? c.warning : c.primary
          ),
          borderRadius: 8,
        },
      ],
    },
    options: chartOptions(c),
  });
}

function chartOptions(c) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? false : { duration: 700 },
    plugins: { legend: { display: false } },
    scales: {
      x: { ticks: { color: c.text }, grid: { display: false } },
      y: { beginAtZero: true, ticks: { color: c.text, precision: 0 }, grid: { color: c.grid } },
    },
  };
}

async function loadOrgs() {
  const res = await api("/api/superadmin/orgs");
  if (!res) return;
  orgsData = await res.json();
  document.getElementById("orgsTable").innerHTML =
    orgsData
      .map(
        (org) => `<tr>
        <td><strong>${escapeHtml(org.name)}</strong><br><small class="sa-muted">${escapeHtml(org.slug)}</small></td>
        <td>${escapeHtml(org.admin_username || "—")}</td>
        <td>${org.plan_name ? escapeHtml(org.plan_name) : '<span class="sa-muted">No plan</span>'}</td>
        <td>${fmt(org.groups)}</td>
        <td>${fmt(org.agents)}</td>
        <td>${fmt(org.managers)}</td>
        <td>${fmt(org.messages_month)} <small class="sa-muted">/ ${fmt(org.messages_total)} total</small></td>
        <td><span class="badge ${org.status === "active" ? "badge-receiving" : "badge-idle"}">${escapeHtml(org.status)}</span></td>
        <td class="sa-actions">
          <button class="btn btn-primary btn-sm" onclick="openAdmin(${org.id})"><i class="fa-solid fa-right-to-bracket"></i> Open admin</button>
          <button class="btn btn-secondary btn-sm" onclick="openOrgModal(${org.id})" aria-label="Edit"><i class="fa-solid fa-pen"></i></button>
          ${org.id === 1 ? "" : `<button class="btn btn-danger btn-sm" onclick="deleteOrg(${org.id})" aria-label="Delete"><i class="fa-solid fa-trash"></i></button>`}
        </td>
      </tr>`
      )
      .join("") || `<tr><td colspan="9" class="empty">No organizations yet</td></tr>`;
}

async function loadPlans() {
  const res = await api("/api/superadmin/plans");
  if (!res) return;
  plansData = await res.json();
  document.getElementById("plansTable").innerHTML =
    plansData
      .map(
        (p) => `<tr>
        <td><strong>${escapeHtml(p.name)}</strong>${p.active ? "" : ' <small class="sa-muted">(inactive)</small>'}</td>
        <td>${fmtMoney(p.price_monthly, p.currency)}</td>
        <td>${p.message_limit == null ? "Unlimited" : fmt(p.message_limit)}</td>
        <td>${p.max_groups == null ? "Unlimited" : fmt(p.max_groups)}</td>
        <td>${p.max_agents == null ? "Unlimited" : fmt(p.max_agents)}</td>
        <td>${p.is_public ? "Public" : "Hidden"}</td>
        <td class="sa-actions">
          <button class="btn btn-secondary btn-sm" onclick="openPlanModal(${p.id})" aria-label="Edit"><i class="fa-solid fa-pen"></i></button>
          <button class="btn btn-danger btn-sm" onclick="deletePlan(${p.id})" aria-label="Delete"><i class="fa-solid fa-trash"></i></button>
        </td>
      </tr>`
      )
      .join("") || `<tr><td colspan="7" class="empty">No plans yet</td></tr>`;
}

function closeModal(id) {
  document.getElementById(id)?.classList.remove("show");
}

async function ensurePlansLoaded() {
  if (plansData.length) return;
  const res = await api("/api/superadmin/plans");
  if (res) plansData = await res.json();
}

async function openOrgModal(id) {
  await ensurePlansLoaded();
  const org = id ? orgsData.find((o) => o.id === id) : null;
  document.getElementById("orgModalTitle").textContent = org ? `Edit ${org.name}` : "New organization";
  document.getElementById("orgId").value = org ? org.id : "";
  document.getElementById("orgName").value = org ? org.name : "";
  document.getElementById("orgPlan").innerHTML =
    `<option value="">No plan (unlimited)</option>` +
    plansData
      .map((p) => `<option value="${p.id}">${escapeHtml(p.name)} · ${fmtMoney(p.price_monthly, p.currency)}</option>`)
      .join("");
  document.getElementById("orgPlan").value = org?.plan_id ? String(org.plan_id) : "";
  document.getElementById("orgStatusGroup").hidden = !org;
  document.getElementById("orgStatus").value = org?.status || "active";
  document.getElementById("orgAdminFields").hidden = Boolean(org);
  document.getElementById("orgAdminUsername").value = "";
  document.getElementById("orgAdminPhone").value = "";
  document.getElementById("orgAdminPassword").value = "";
  document.getElementById("orgAdminPasswordLabel").textContent = org
    ? "Reset admin password (leave blank to keep)"
    : "Admin password";
  document.getElementById("orgModal").classList.add("show");
}

async function saveOrg() {
  const id = document.getElementById("orgId").value;
  const planVal = document.getElementById("orgPlan").value;
  const body = {
    name: document.getElementById("orgName").value.trim(),
    planId: planVal ? Number(planVal) : null,
  };
  const password = document.getElementById("orgAdminPassword").value;
  let res;
  if (id) {
    body.status = document.getElementById("orgStatus").value;
    if (password) body.adminPassword = password;
    res = await api(`/api/superadmin/orgs/${id}`, { method: "PATCH", body: JSON.stringify(body) });
  } else {
    body.adminUsername = document.getElementById("orgAdminUsername").value.trim();
    body.adminPhone = document.getElementById("orgAdminPhone").value.trim();
    body.adminPassword = password;
    res = await api("/api/superadmin/orgs", { method: "POST", body: JSON.stringify(body) });
  }
  if (!res) return;
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Save failed", "error");
  closeModal("orgModal");
  showToast(id ? "Organization updated" : "Organization created");
  refreshCurrent();
}

async function deleteOrg(id) {
  const org = orgsData.find((o) => o.id === id);
  if (!confirm(`Delete ${org?.name || "this organization"} and all its groups, staff and sessions?`)) return;
  const res = await api(`/api/superadmin/orgs/${id}`, { method: "DELETE" });
  if (!res) return;
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Delete failed", "error");
  showToast("Organization deleted");
  refreshCurrent();
}

async function openAdmin(id) {
  const res = await api(`/api/superadmin/orgs/${id}/impersonate`, { method: "POST" });
  if (!res) return;
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Could not open admin", "error");
  localStorage.setItem("authToken", data.token);
  localStorage.setItem("userRole", "admin");
  localStorage.setItem("username", data.orgName);
  localStorage.setItem("impersonatingOrg", data.orgName);
  window.location.href = "/";
}

function openPlanModal(id) {
  const p = id ? plansData.find((x) => x.id === id) : null;
  document.getElementById("planModalTitle").textContent = p ? `Edit ${p.name}` : "New plan";
  document.getElementById("planId").value = p ? p.id : "";
  document.getElementById("planName").value = p?.name || "";
  document.getElementById("planPrice").value = p ? p.price_monthly : "";
  document.getElementById("planCurrency").value = p?.currency || "INR";
  document.getElementById("planMessages").value = p?.message_limit ?? "";
  document.getElementById("planGroups").value = p?.max_groups ?? "";
  document.getElementById("planAgents").value = p?.max_agents ?? "";
  document.getElementById("planFeatures").value = (p?.features || []).join("\n");
  document.getElementById("planSort").value = p?.sort_order ?? plansData.length + 1;
  document.getElementById("planPublic").checked = p ? p.is_public : true;
  document.getElementById("planActive").checked = p ? p.active : true;
  document.getElementById("planModal").classList.add("show");
}

async function savePlan() {
  const id = document.getElementById("planId").value;
  const body = {
    name: document.getElementById("planName").value.trim(),
    price_monthly: document.getElementById("planPrice").value,
    currency: document.getElementById("planCurrency").value.trim() || "INR",
    message_limit: document.getElementById("planMessages").value,
    max_groups: document.getElementById("planGroups").value,
    max_agents: document.getElementById("planAgents").value,
    features: document.getElementById("planFeatures").value,
    sort_order: document.getElementById("planSort").value,
    is_public: document.getElementById("planPublic").checked,
    active: document.getElementById("planActive").checked,
  };
  const res = await api(id ? `/api/superadmin/plans/${id}` : "/api/superadmin/plans", {
    method: id ? "PUT" : "POST",
    body: JSON.stringify(body),
  });
  if (!res) return;
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Save failed", "error");
  closeModal("planModal");
  showToast(id ? "Plan updated" : "Plan created");
  plansData = [];
  loadPlans();
}

async function deletePlan(id) {
  const p = plansData.find((x) => x.id === id);
  if (!confirm(`Delete plan ${p?.name || ""}? Organizations on it will have no plan.`)) return;
  const res = await api(`/api/superadmin/plans/${id}`, { method: "DELETE" });
  if (!res) return;
  showToast("Plan deleted");
  plansData = [];
  loadPlans();
}

function openPasswordModal() {
  document.getElementById("saNewUsername").value = localStorage.getItem("superadminUser") || "";
  document.getElementById("saCurrentPassword").value = "";
  document.getElementById("saNewPassword").value = "";
  document.getElementById("saPasswordModal").classList.add("show");
}

async function saveSuperAdminPassword() {
  const newUsername = document.getElementById("saNewUsername").value.trim();
  const currentPassword = document.getElementById("saCurrentPassword").value;
  const newPassword = document.getElementById("saNewPassword").value;
  if (!currentPassword || !newPassword) {
    return showToast("Enter current and new password", "error");
  }
  const res = await api("/api/superadmin/password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword, newUsername }),
  });
  if (!res) return;
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Update failed", "error");
  localStorage.setItem("superadminToken", data.token);
  localStorage.setItem("superadminUser", data.username);
  document.getElementById("saWho").textContent = data.username;
  closeModal("saPasswordModal");
  showToast("Credentials updated");
}

(async function init() {
  if (!saToken()) {
    window.location.replace("/superadmin/login");
    return;
  }
  const res = await api("/api/superadmin/me");
  if (!res) return;
  const me = await res.json();
  document.getElementById("saWho").textContent = me.username;
  loadOverview();
})();
