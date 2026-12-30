// Agents and managers: list helpers and the /agent/:id and /manager/:id pages.
(function (root) {
  const A = typeof module !== "undefined" && module.exports ? require("./assign-ui") : root;
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const one = (kind) => kind.slice(0, -1);
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  const nameOf = (p) => p.username || p.phone || `#${p.id}`;
  const day = (v) => (v ? new Date(v).toLocaleDateString() : "—");

  function parsePersonPath(pathname) {
    const m = /^\/(agent|manager)\/([1-9]\d{0,9})(?:\/(groups))?\/?$/.exec(String(pathname || ""));
    if (!m || Number(m[2]) > 2147483647) return null;
    return { kind: m[1] + "s", id: Number(m[2]), view: m[3] || "overview" };
  }
  const personPath = (kind, id, view) => `/${one(kind)}/${id}${view === "groups" ? "/groups" : ""}`;

  function groupsByPerson(groups, kind) {
    const map = new Map();
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const id of g[one(kind) + "_ids"] || []) {
        const k = Number(id);
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(g.code);
      }
    }
    for (const list of map.values()) list.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return map;
  }
  function filterPeople(people, query, map, roleOf) {
    if (!String(query || "").trim()) return people;
    const items = people.map((p) => {
      const i = A.personItem(p, roleOf ? roleOf(p) : "");
      i.text += " " + (map.get(Number(p.id)) || []).join(" ").toLowerCase();
      i.p = p;
      return i;
    });
    return A.filterAssignItems(items, query).map((i) => i.p);
  }
  const groupsLabel = (list = []) => (list.length > 3 ? `${list.slice(0, 3).join(", ")} +${list.length - 3} more` : list.join(", "));

  const pure = { parsePersonPath, personPath, groupsByPerson, filterPeople, groupsLabel };
  if (typeof module !== "undefined" && module.exports) { module.exports = pure; return; }

  const $ = (id) => document.getElementById(id);
  const cfg = {
    agents: { data: () => agentsData, load: () => loadAgents(), create: "openCreateAgentModal()", reset: (id) => resetAgentPassword(id), del: (id) => deleteAgent(id) },
    managers: { data: () => managersData, load: () => loadManagers(), create: "openCreateManagerModal()", reset: (id) => resetManagerPassword(id), del: (id) => deleteManager(id), role: (p) => roleNameOf(p) },
  };
  const loaded = {}, failed = {}, drawn = {};
  let knownGroups = null;
  const roleChip = (p) => `<span class="rates-chip${p.custom_role_id ? "" : " is-default"}">${esc(roleNameOf(p))}</span>`;

  function renderPeople(kind) {
    const tbody = $(kind + "Table"), cards = $(kind + "Cards"), c = cfg[kind];
    if (!tbody || !cards) return;
    const cols = c.role ? 6 : 5;
    const all = c.data();
    const draw = (rows, grid) => {
      if (drawn[kind] === rows + grid) return; // keep focus and avoid replaying animations
      drawn[kind] = rows + grid;
      tbody.innerHTML = rows; cards.innerHTML = grid;
    };
    if (!loaded[kind]) {
      if (failed[kind]) {
        const msg = `Could not load ${kind}. <button type="button" class="btn btn-secondary btn-sm" data-people-retry>Retry</button>`;
        draw(`<tr><td colspan="${cols}" class="empty">${msg}</td></tr>`, `<div class="empty-state"><p>${msg}</p></div>`);
      }
      return;
    }
    if (Array.isArray(allGroupsData)) knownGroups = allGroupsData;
    const map = groupsByPerson(knownGroups, kind);
    const list = filterPeople(all, $(kind + "Search").value, map, c.role);
    $(kind + "Count").textContent = String(all.length);
    if (!list.length) {
      const msg = all.length ? `No ${kind} match your search.` : `No ${kind} yet.`;
      const btn = all.length ? "" : `<button type="button" class="btn btn-primary" onclick="${c.create}"><i class="fa-solid fa-plus"></i> Create ${one(kind)}</button>`;
      draw(`<tr><td colspan="${cols}" class="empty">${msg}</td></tr>`, `<div class="empty-state"><p>${msg}</p>${btn}</div>`);
      return;
    }
    const view = list.map((p) => {
      const id = Number(p.id), g = map.get(id) || [], name = esc(nameOf(p));
      return {
        p, name, attr: `data-${one(kind)}-id="${id}"`, phone: esc(p.phone || "—"), created: esc(day(p.created_at)),
        groups: g.length ? esc(groupsLabel(g)) : knownGroups ? "None" : "—", title: esc(g.join(", ")), none: !g.length,
        act: `<button type="button" class="btn btn-secondary btn-sm" onclick="editMemberGroups('${kind}', ${id})" aria-label="Edit groups for ${name}"><i class="fa-solid fa-pen" aria-hidden="true"></i> Edit groups</button>`,
      };
    });
    draw(
      view.map((v) => `<tr class="person-row" ${v.attr}>
        <td><button type="button" class="btn btn-link dashboard-group-open"><strong>${v.name}</strong></button></td>
        <td>${v.phone}</td>${c.role ? `<td>${roleChip(v.p)}</td>` : ""}
        <td title="${v.title}">${v.none ? `<span class="muted">${v.groups}</span>` : v.groups}</td>
        <td>${v.created}</td><td class="actions">${v.act}</td></tr>`).join(""),
      view.map((v) => `<article class="entity-card entity-card--group" ${v.attr} role="button" tabindex="0">
        <div class="entity-card-top"><h3>${v.name}</h3>${c.role ? roleChip(v.p) : ""}</div>
        <p class="entity-card-times"><i class="fa-solid fa-phone" aria-hidden="true"></i> ${v.phone}</p>
        <p class="entity-card-agents muted">Groups: ${v.groups}</p>
        <p class="entity-card-agents muted">Created ${v.created}</p>
        <div class="entity-card-actions">${v.act}</div></article>`).join("")
    );
  }
  function peopleLoaded(kind, ok) {
    if (ok) loaded[kind] = true;
    failed[kind] = !ok;
    renderPeople(kind);
  }
  async function loadPeoplePage(kind) {
    if (userRole !== "admin") return;
    await Promise.all([cfg[kind].load().catch(() => peopleLoaded(kind, false)), loadGroupsPage().catch(() => {})]);
    if (page?.kind === kind) await reloadPersonPage();
  }

  /* Detail page */
  let page = null;
  const currentPerson = () => page;
  const backBtn = () => document.querySelector('.topbar [onclick="closeGroupSlotsPage()"]');
  function labelBack(text) { const b = backBtn(); b.setAttribute("aria-label", text); b.title = text; }
  function setHeader(p) {
    const title = p.person ? nameOf(p.person) : cap(one(page.kind));
    const sub = p.person ? [cfg[page.kind].role ? roleNameOf(p.person) : "Agent", p.person.phone].filter(Boolean).join(" · ") : "";
    $("groupSlotPageTitle").textContent = title;
    $("groupPageSummary").textContent = sub;
    setPageChrome(page.kind, { title, greeting: sub });
  }
  function activateTab(kind) {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + kind));
    document.querySelectorAll(".sidebar nav a").forEach((a) => a.classList.toggle("active", a.dataset.tab === kind));
  }

  function showPersonPage({ kind, id, view }) {
    if (groupSlotDetailCode) hideGroupSlotsUI();
    if (!page || page.kind !== kind || page.id !== id) {
      unmountGroupMembers();
      const known = cfg[kind].data().find((x) => x.id === id) || null;
      page = { kind, id, view, person: known, seq: 0, shown: "", meta: "" };
      $("groupSlotPageDate").value = history.state?.personDate || getTodayIndiaIso();
      $("personError").hidden = true;
      $("personBody").hidden = true;
      $("personLoading").hidden = false;
      $("personActions").hidden = !known;
      for (const [b, what] of [["personReset", "Reset password"], ["personDelete", `Delete ${one(kind)}`]]) { $(b).title = what; $(b).setAttribute("aria-label", what); }
      labelBack(`Back to ${kind}`);
    }
    activateTab(kind);
    $("mainTabsBundle").hidden = true;
    $("page-person").hidden = false;
    setHeader(page);
    setPersonView(view);
    closeSidebar();
    return reloadPersonPage();
  }
  function setPersonView(view) {
    page.view = view;
    const groups = view === "groups";
    $("personOverview").hidden = groups;
    $("personGroups").hidden = !groups;
    $("groupDateNav").hidden = groups;
    document.querySelectorAll("[data-person-view]").forEach((b) => {
      const on = b.dataset.personView === view;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    if (groups) mountMemberGroups($("personGroups"), page.kind, page.id, { onSaved: () => { loadGroupsPage().catch(() => {}); reloadPersonPage(); } });
    else unmountGroupMembers();
  }
  function switchPersonView(view) {
    if (!page || view === page.view || !confirmLeaveGroupRates()) return;
    history.replaceState(history.state || {}, "", personPath(page.kind, page.id, view));
    setPersonView(view);
    if (view === "overview") reloadPersonPage();
  }
  function openPersonPage(kind, id, view = "overview") {
    id = Number(id);
    if (!id) return;
    if (page?.kind === kind && page.id === id) return;
    history.pushState({ klView: "person" }, "", personPath(kind, id, view));
    window.scrollTo(0, 0);
    return showPersonPage({ kind, id, view });
  }
  function hidePersonPage() {
    if (!page) return;
    page = null;
    unmountGroupMembers();
    $("page-person").hidden = true;
    $("mainTabsBundle").hidden = false;
    $("groupPageSummary").textContent = "";
    labelBack("Back to groups");
  }
  function leavePersonPage() {
    if (history.state?.klView === "person") return history.back();
    history.replaceState({}, "", "/");
    hidePersonPage();
    restoreActiveTabChrome();
    refreshVisibleView();
  }
  function closePersonPage() { if (confirmLeaveGroupRates()) leavePersonPage(); }
  function personDeleted(kind, id) { if (page?.kind === kind && page.id === Number(id)) leavePersonPage(); }
  const resetCurrentPerson = () => page && cfg[page.kind].reset(page.id);
  const deleteCurrentPerson = () => page && cfg[page.kind].del(page.id);

  async function reloadPersonPage() {
    const p = page;
    if (!p) return;
    const inp = $("groupSlotPageDate"), today = getTodayIndiaIso();
    if (!inp.value) inp.value = today;
    const date = inp.value, seq = ++p.seq;
    // Remember the day so returning from a group keeps it.
    if (history.state?.personDate !== date) history.replaceState({ ...(history.state || {}), personDate: date }, "");
    document.querySelector('[data-day-step="0"]').hidden = date === today;
    if (p.view === "groups") refreshGroupMembers();
    let res, data = {};
    try {
      res = await fetch(`/api/${p.kind}/${p.id}?date=${encodeURIComponent(date)}`, { headers: getAuthHeaders() });
      data = await res.json().catch(() => ({}));
    } catch { res = null; }
    if (res?.status === 401) return logout();
    if (page !== p || seq !== p.seq) return;
    if (res && [400, 403, 404].includes(res.status)) {
      showToast(data.error || `Could not load this ${one(p.kind)}.`, "error");
      return leavePersonPage();
    }
    $("personLoading").hidden = true;
    $("personError").hidden = Boolean(res?.ok);
    if (!res?.ok) {
      if (p.shown !== date) $("personBody").hidden = true;
      return;
    }
    p.shown = date;
    p.person = data[one(p.kind)] || {};
    const who = p.person, s = data.summary || {}, groups = data.groups || [];
    setHeader(p);
    $("personActions").hidden = false;
    $("personBody").hidden = false;
    const fact = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
    const meta = fact("Username", esc(who.username || "—")) + fact("Phone", esc(who.phone || "—")) +
      (p.kind === "managers" ? `<div><dt><label for="managerRoleSelect">Role</label></dt><dd><select id="managerRoleSelect" class="input input-sm role-select" onchange="changeManagerRole(${p.id}, this)">${roleOptionsHtml(who.custom_role_id)}</select></dd></div>` : "") +
      fact("Created", who.created_at ? esc(new Date(who.created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })) : "—");
    const sel = $("managerRoleSelect");
    // Live updates must not close a role list that is in use.
    if (meta !== p.meta || sel?.disabled) {
      if (!(sel && document.activeElement === sel && !sel.disabled)) { $("personMeta").innerHTML = meta; p.meta = meta; }
    }
    const stat = (n, label, icon, color) => `<div class="stat-card"><div class="stat-icon ${color}"><i class="fa-solid ${icon}" aria-hidden="true"></i></div><div class="stat-info"><h3>${Number(n) || 0}</h3><p>${label}</p></div></div>`;
    put("personStats", stat(s.totalGroups, "Assigned groups", "fa-users", "bg-blue") + stat(s.activeSessions, "Active sessions", "fa-bolt", "bg-green") +
      stat(s.endedToday, "Excel ready", "fa-file-excel", "bg-purple") + stat(s.totalMessagesToday, "Messages", "fa-message", "bg-orange"));
    $("personGroupCount").textContent = groups.length;
    const none = `No groups assigned yet. <button type="button" class="btn btn-secondary btn-sm" onclick="switchPersonView('groups')">Assign groups</button>`;
    const times = (g) => esc((g.times || []).join(", ") || "—");
    const nums = (g) => [["Sessions", g.totalSessions], ["Active", g.activeSessions], ["Excel ready", g.excelReady], ["Messages", g.totalMessages]].map(([k, v]) => [k, Number(v) || 0]);
    put("personGroupTable", groups.length ? groups.map((g) => `<tr class="person-row" data-open-group="${esc(g.code)}">
      <td><button type="button" class="btn btn-link dashboard-group-open"><strong>${esc(g.code)}</strong></button></td><td>${times(g)}</td>${nums(g).map(([, v]) => `<td>${v}</td>`).join("")}</tr>`).join("")
      : `<tr><td colspan="6" class="empty">${none}</td></tr>`);
    put("personGroupCards", groups.length ? groups.map((g) => `<article class="entity-card entity-card--group" data-open-group="${esc(g.code)}" role="button" tabindex="0">
      <div class="entity-card-top"><h3>${esc(g.code)}</h3></div><p class="entity-card-times"><i class="fa-solid fa-clock" aria-hidden="true"></i> ${times(g)}</p>
      <dl class="slot-card-facts">${nums(g).map(([k, v]) => fact(k, v)).join("")}</dl></article>`).join("")
      : `<div class="empty-state"><p>${none}</p></div>`);
  }
  function put(id, html) { const el = $(id); if (el._html !== html) { el._html = html; el.innerHTML = html; } }

  function bindPeopleUi() {
    for (const kind of Object.keys(cfg)) {
      const tab = $("tab-" + kind), attr = `data-${one(kind)}-id`;
      tab.addEventListener("click", (e) => {
        if (e.target.closest("[data-people-retry]")) return loadPeoplePage(kind);
        if (e.target.closest("td.actions, .entity-card-actions") || String(window.getSelection?.() || "")) return;
        const row = e.target.closest(`[${attr}]`);
        if (row) openPersonPage(kind, row.getAttribute(attr));
      });
      tab.addEventListener("keydown", (e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target.matches(`article[${attr}]`)) { e.preventDefault(); openPersonPage(kind, e.target.getAttribute(attr)); }
      });
    }
    const open = (e) => { const r = e.target.closest("[data-open-group]"); if (r) openGroupSlotDetail(r.dataset.openGroup, "slots", true); };
    $("personOverview").addEventListener("click", open);
    $("personOverview").addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && e.target.matches("article[data-open-group]")) { e.preventDefault(); open(e); }
    });
  }

  Object.assign(root, pure, { renderPeople, peopleLoaded, loadPeoplePage, currentPerson, showPersonPage, openPersonPage, hidePersonPage,
    closePersonPage, personDeleted, switchPersonView, reloadPersonPage, resetCurrentPerson, deleteCurrentPerson, bindPeopleUi });
})(typeof window !== "undefined" ? window : globalThis);
