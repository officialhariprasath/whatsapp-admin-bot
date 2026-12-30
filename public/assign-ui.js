// Searchable picker for assigning agents, managers and groups.
(function (root) {
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const PAGE = 100;
  const loose = (s) => String(s ?? "").toLowerCase().replace(/[_.\-]+/g, " ");
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  function personItem(p, tag = "") {
    const phone = String(p.phone || "");
    const name = p.username || phone || `#${p.id}`;
    return { id: Number(p.id), name, sub: phone || "No number", tag, phone: phone.replace(/\D/g, ""), text: `${name} ${tag}`.toLowerCase() };
  }
  function groupItem(g) {
    const sub = (g.times || []).join(", ");
    return { id: g.code, name: g.code, sub: sub || "No time slots", tag: "", phone: "", text: `${g.code} ${sub}`.toLowerCase() };
  }

  function phoneMatches(phone, digits) {
    if (!phone || !digits) return false;
    if (phone.includes(digits)) return true;
    // Stored numbers drop the country code, so "+91 98…" and "098…" must still match.
    const local = digits.replace(/^(0091|091|91|0)/, "");
    return (digits.length > 10 || digits.startsWith("0")) && local.length >= 3 && phone.includes(local.slice(-10));
  }
  function filterAssignItems(items, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return items;
    if (/^[+\d\s\-().]+$/.test(q) && /\d/.test(q)) {
      const digits = q.replace(/\D/g, "");
      const local = /^\+\s*91/.test(q) ? digits.slice(2) : "";
      return items.filter((i) => phoneMatches(i.phone, digits) || (local && i.phone.startsWith(local)) || i.text.includes(q));
    }
    const words = q.split(/\s+/);
    return items.filter((i) => words.every((w) => i.text.includes(w) || (loose(w).trim() && loose(i.text).includes(loose(w))) || (/^\+?\d+$/.test(w) && phoneMatches(i.phone, w.replace(/\D/g, "")))));
  }

  function createSelection(initial = []) {
    const start = new Set(initial), now = new Set(initial);
    const diff = () => ({ add: [...now].filter((x) => !start.has(x)), remove: [...start].filter((x) => !now.has(x)) });
    return {
      has: (x) => now.has(x),
      toggle: (x) => (now.has(x) ? now.delete(x) : now.add(x)),
      set: (xs, on) => xs.forEach((x) => (on ? now.add(x) : now.delete(x))),
      values: () => [...now],
      size: () => now.size,
      diff,
      changes: () => { const d = diff(); return d.add.length + d.remove.length; },
    };
  }

  const avatar = (i) => `<span class="assign-avatar" aria-hidden="true">${esc(String(i.name).slice(0, 1).toUpperCase())}</span>`;
  const who = (i) => `<span class="assign-who"><span class="assign-name">${esc(i.name)}${i.tag ? ` <span class="rates-chip">${esc(i.tag)}</span>` : ""}</span><span class="assign-sub">${esc(i.sub)}</span></span>`;
  const assignRowHtml = (i, on) => `<label class="assign-row"><input type="checkbox" value="${esc(i.id)}"${on ? " checked" : ""}>${avatar(i)}${who(i)}</label>`;
  const searchHtml = (hint) => `<div class="assign-search"><i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i><input type="search" class="input" data-assign-search placeholder="${esc(hint)}" aria-label="${esc(hint)}" autocomplete="off"></div>`;

  const byName = (a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true, sensitivity: "base" });

  /** Mounts a picker in `host`. noun: "agent" | "manager" | "group". */
  function mountAssignPicker(host, { items, selected = [], noun, onChange, compact = false, emptyText, keep, searchAll = false }) {
    const sel = createSelection(selected);
    const known = new Set(items.map((i) => i.id));
    // Selections missing from the list stay visible so they are never dropped silently.
    const all = [...items, ...selected.filter((id) => !known.has(id)).map((id) => ({ id, name: `#${id}`, sub: "Unavailable", tag: "", phone: "", text: `#${id}` }))]
      .sort((a, b) => sel.has(b.id) - sel.has(a.id) || byName(a, b));
    const byKey = new Map(all.map((i) => [String(i.id), i]));
    const hint = noun === "group" ? "Search groups by name or time slot" : `Search ${noun}s by name or number`;
    let query = keep?.query || "", onlySel = Boolean(keep?.onlySel), limit = keep?.limit || PAGE, pinned = onlySel ? new Set(selected) : null;
    host._picker = sel;
    host._pickerState = () => ({ query, onlySel, limit });
    host.classList.add("assign-host");
    if (!all.length) {
      host.innerHTML = `<p class="assign-empty">${esc(emptyText || `No ${noun}s created yet.`)}</p>`;
      return sel;
    }
    host.innerHTML = `<div class="assign-picker${compact ? " is-compact" : ""}">
      ${searchHtml(hint)}
      <div class="assign-tools">
        <div class="assign-filter" role="group" aria-label="Show">
          <button type="button" data-assign-filter="all" aria-pressed="true">All (${all.length})</button>
          <button type="button" data-assign-filter="sel" aria-pressed="false"></button>
        </div>
        <button type="button" class="btn-link" data-assign-bulk></button>
      </div>
      <div class="assign-list" role="group" aria-label="${esc(noun)}s"></div></div>`;
    const q = (s) => host.querySelector(s);
    const list = q(".assign-list");
    const matches = () => filterAssignItems(onlySel ? all.filter((i) => pinned.has(i.id)) : all, query);

    function sync() {
      q('[data-assign-filter="sel"]').textContent = `Selected (${sel.size()})`;
      host.querySelectorAll("[data-assign-filter]").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.assignFilter === "sel") === onlySel)));
      const m = matches(), bulk = q("[data-assign-bulk]");
      const every = m.length > 0 && m.every((i) => sel.has(i.id));
      bulk.hidden = !m.length;
      bulk.dataset.on = every ? "0" : "1";
      bulk.textContent = `${every ? "Clear" : "Select"} ${query || onlySel ? `${m.length} matching` : `all ${m.length}`}`;
    }
    function draw() {
      const m = matches();
      list.innerHTML = m.length
        ? m.slice(0, limit).map((i) => assignRowHtml(i, sel.has(i.id))).join("") +
          (m.length > limit ? `<button type="button" class="btn-link assign-more" data-assign-more>Show more (${m.length - limit} left)</button>` : "")
        : `<p class="assign-empty">${query ? `No ${noun}s match “${esc(query)}”.` : `No ${noun}s selected.`}</p>`;
      sync();
    }
    const changed = () => { sync(); onChange?.(sel); };
    host.oninput = (e) => {
      if (!e.target.matches("[data-assign-search]")) return;
      query = e.target.value; limit = PAGE;
      // On the Members tab a search always covers everyone, so people outside the group are found.
      if (searchAll && query.trim()) onlySel = false;
      draw(); list.scrollTop = 0;
    };
    host.onchange = (e) => {
      if (e.target.type !== "checkbox") return;
      sel.set([byKey.get(e.target.value).id], e.target.checked);
      changed();
    };
    host.onkeydown = (e) => {
      if (!e.target.matches("[data-assign-search]")) return;
      if (e.key === "Escape" && e.target.value) { e.stopPropagation(); e.preventDefault(); e.target.value = ""; query = ""; draw(); }
      if (e.key === "ArrowDown") { e.preventDefault(); list.querySelector("input")?.focus(); }
      if (e.key === "Enter") {
        e.preventDefault();
        const m = matches();
        if (query && m.length === 1) { sel.set([m[0].id], true); draw(); changed(); }
      }
    };
    host.onclick = (e) => {
      const f = e.target.closest("[data-assign-filter]");
      if (f) { onlySel = f.dataset.assignFilter === "sel"; pinned = new Set(sel.values()); limit = PAGE; draw(); list.scrollTop = 0; }
      else if (e.target.closest("[data-assign-more]")) { const top = list.scrollTop, at = limit; limit += PAGE; draw(); list.scrollTop = top; list.querySelectorAll("input")[at]?.focus({ preventScroll: true }); }
      else {
        const b = e.target.closest("[data-assign-bulk]");
        if (b) { sel.set(matches().map((i) => i.id), b.dataset.on === "1"); draw(); changed(); }
      }
    };
    q("[data-assign-search]").value = query;
    draw();
    return sel;
  }
  const getAssignPicker = (id) => document.getElementById(id)?._picker || createSelection();

  async function api(url, method = "GET", body) {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json", "x-auth-token": localStorage.getItem("authToken") || "" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401 && typeof root.logout === "function") root.logout();
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong. Please try again."), { status: res.status });
    return data;
  }
  const toast = (m, t) => typeof root.showToast === "function" && root.showToast(m, t);
  const summary = ({ add, remove }) => [add.length && `${add.length} to add`, remove.length && `${remove.length} to remove`].filter(Boolean).join(", ") || "No changes";

  let dialog = null;
  function closeAssignDialog(force) {
    if (!dialog) return;
    if (!force && (dialog.busy || (dialog.sel.changes() && !confirm("Discard your unsaved changes?")))) return;
    const { el, back, onKey, onUnload } = dialog;
    dialog = null;
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("beforeunload", onUnload);
    el.remove();
    if (back?.isConnected) back.focus();
  }
  const panelDirty = () => Boolean(panel && Object.values(panel.cards).some((c) => c.sel.changes()));
  function confirmLeaveAssignDialog() {
    if (dialog?.busy || (panel && Object.values(panel.cards).some((c) => c.busy))) return false;
    return !(dialog?.sel.changes() || panelDirty()) || confirm("You have unsaved changes. Leave without saving?");
  }
  /** Dialog around a picker. save(diff) persists the changes. */
  function openAssignDialog({ title, subtitle, items, selected, noun, save }) {
    closeAssignDialog(true);
    const el = document.createElement("div");
    el.className = "modal show";
    el.id = "assignModal";
    el.innerHTML = `<div class="modal-content assign-modal" role="dialog" aria-modal="true" aria-labelledby="assignTitle">
      <div class="modal-header"><div><h3 id="assignTitle">${esc(title)}</h3>${subtitle ? `<p class="assign-sub">${esc(subtitle)}</p>` : ""}</div>
        <button type="button" class="close-btn" data-assign-close aria-label="Close">&times;</button></div>
      <div class="modal-body"><div id="assignPicker"></div><p class="assign-error" role="alert" hidden></p></div>
      <div class="modal-footer"><span class="assign-count" aria-live="polite">No changes</span>
        <button type="button" class="btn btn-secondary" data-assign-close>Cancel</button>
        <button type="button" class="btn btn-primary" data-assign-save disabled>Save changes</button></div></div>`;
    const d = (dialog = { el, back: document.activeElement, busy: false });
    document.body.appendChild(el);
    const btn = el.querySelector("[data-assign-save]"), err = el.querySelector(".assign-error");
    d.sel = mountAssignPicker(el.querySelector("#assignPicker"), { items, selected, noun, onChange: (s) => {
      el.querySelector(".assign-count").textContent = summary(s.diff());
      btn.disabled = !s.changes();
    } });
    el.addEventListener("click", async (e) => {
      if (e.target === el || e.target.closest("[data-assign-close]")) return closeAssignDialog();
      if (!e.target.closest("[data-assign-save]") || d.busy) return;
      d.busy = btn.disabled = true; err.hidden = true;
      el.querySelector("#assignPicker").inert = true;
      try {
        await save(d.sel.diff());
        if (dialog === d) closeAssignDialog(true);
      } catch (x) {
        d.busy = btn.disabled = false;
        el.querySelector("#assignPicker").inert = false;
        err.textContent = x.message; err.hidden = false;
        btn.focus();
      }
    });
    d.onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); closeAssignDialog(); }
      if (e.key === "Tab") {
        const f = [...el.querySelectorAll("button:not([disabled]):not([hidden]), input")];
        const edge = e.shiftKey ? f[0] : f[f.length - 1];
        if (document.activeElement === edge || !el.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? f[f.length - 1] : f[0]).focus(); }
      }
    };
    d.onUnload = (e) => { if (d.sel.changes()) { e.preventDefault(); e.returnValue = ""; } };
    document.addEventListener("keydown", d.onKey);
    window.addEventListener("beforeunload", d.onUnload);
    (el.querySelector("[data-assign-search]") || el.querySelector("[data-assign-close]")).focus();
  }

  /** Members tab of the group page: the same picker as Edit group, inline. kinds: ["agents", "managers"]. tagFor(manager) labels custom roles. */
  let panel = null;
  const membersUrl = (code) => `/api/groups/${encodeURIComponent(code)}/members`;
  async function loadMembers(p) {
    if (p.load) return p.load();
    const [groups, ...lists] = await Promise.all([api("/api/groups"), ...p.kinds.map((k) => api(`/api/${k}`))]);
    const g = groups.find((x) => x.code === p.code);
    if (!g) throw Object.assign(new Error("This group is no longer available."), { status: 404 });
    return Object.fromEntries(p.kinds.map((k, n) => [k, {
      items: lists[n].map((x) => personItem(x, k === "managers" ? p.tagFor?.(x) || "" : "")),
      ids: (g[k === "agents" ? "agent_ids" : "manager_ids"] || []).map(Number),
    }]));
  }
  /** Same inline picker for the groups of one agent or manager. */
  function mountMemberGroups(host, kind, id, opts) {
    const key = kind === "agents" ? "agent_ids" : "manager_ids";
    return mountGroupMembers(host, kind + "/" + id, { ...opts, kinds: ["groups"],
      load: async () => {
        const groups = await api("/api/groups");
        return { groups: { items: groups.map(groupItem), ids: groups.filter((g) => (g[key] || []).map(Number).includes(Number(id))).map((g) => g.code) } };
      },
      save: async (delta) => (await api(`/api/${kind}/${id}/groups`, "PATCH", delta)).groups,
    });
  }
  const TITLES = { agents: "Agents", managers: "Managers", groups: "Groups" };
  function syncCard(c) {
    const n = c.sel.changes();
    c.el.querySelector(".assign-count").textContent = summary(c.sel.diff());
    c.el.querySelector("[data-members-save]").disabled = c.busy || !n;
    c.el.querySelector("[data-members-cancel]").disabled = c.busy || !n;
    c.host.inert = c.busy;
    c.el.querySelector(".assign-card-foot").hidden = !c.host.querySelector(".assign-list");
  }
  function drawCard(p, kind, done) {
    const c = p.cards[kind], { items, ids } = p.data[kind];
    const focused = c.host.contains(document.activeElement) && document.activeElement.matches("[data-assign-search]");
    const top = c.host.querySelector(".assign-list")?.scrollTop || 0;
    c.sig = JSON.stringify([items, ids]);
    c.el.querySelector(".assign-total").textContent = ids.length;
    c.el.querySelector(".assign-error").hidden = true;
    c.sel = mountAssignPicker(c.host, { items, selected: ids, noun: kind.slice(0, -1), searchAll: true, keep: done ? { ...c.host._pickerState?.(), onlySel: false } : c.host._pickerState?.(), onChange: () => {
      syncCard(c);
      // Edits undone by hand: show any update that arrived meanwhile.
      const d = p.data?.[kind];
      if (d && !c.sel.changes() && c.sig !== JSON.stringify([d.items, d.ids])) drawCard(p, kind);
    } });
    const list = c.host.querySelector(".assign-list");
    if (list) list.scrollTop = top;
    if (focused) c.host.querySelector("[data-assign-search]")?.focus({ preventScroll: true });
    syncCard(c);
  }
  async function refreshGroupMembers() {
    const p = panel;
    if (!p) return false;
    let run = (p.run = loadPanel(p)), ok = await run;
    while (run !== p.run) ok = await (run = p.run); // a newer load replaced this one
    return ok;
  }
  async function loadPanel(p) {
    const seq = ++p.seq;
    try {
      const data = await loadMembers(p);
      if (panel !== p || seq !== p.seq) return;
      p.data = data;
      if (!p.host.querySelector("[data-members]")) {
        p.host.innerHTML = `<div class="kl-slot-results-bar" data-members-stale role="alert" hidden><span class="muted">Could not refresh this list.</span><button type="button" class="btn btn-secondary btn-sm" data-members-retry>Retry</button></div>
          <div class="assign-grid">${p.kinds.map((k) => `<section class="card assign-card" data-members="${k}" aria-label="${k}">
          <div class="assign-card-head"><h3>${TITLES[k]} <span class="assign-total" title="Assigned"></span></h3><span class="assign-sub">Tick to add, untick to remove</span></div>
          <div class="assign-card-body"></div><p class="assign-error" role="alert" hidden></p>
          <div class="assign-card-foot"><span class="assign-count" aria-live="polite"></span>
            <button type="button" class="btn btn-secondary btn-sm" data-members-cancel>Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" data-members-save>Save changes</button></div></section>`).join("")}</div>`;
        for (const k of p.kinds) {
          const el = p.host.querySelector(`[data-members="${k}"]`);
          p.cards[k] = { el, host: el.querySelector(".assign-card-body"), busy: false };
        }
      }
      p.host.querySelector("[data-members-stale]").hidden = true;
      for (const k of p.kinds) {
        const c = p.cards[k];
        // Never overwrite edits in progress; saving sends only those edits.
        if (c.sel && (c.busy || c.sel.changes() || c.sig === JSON.stringify([data[k].items, data[k].ids]))) continue;
        drawCard(p, k);
      }
      return true;
    } catch (x) {
      if (panel === p && seq === p.seq && (!p.data || x.status === 403 || x.status === 404)) { p.data = null; p.cards = {}; }
      else if (panel === p && seq === p.seq) p.host.querySelector("[data-members-stale]").hidden = false;
      if (panel === p && seq === p.seq && !p.data) p.host.innerHTML = `<div class="card assign-card"><p class="assign-empty" role="alert">${esc(x.message)}</p><button type="button" class="btn btn-secondary btn-sm" data-members-retry>Retry</button></div>`;
      return false;
    }
  }
  function mountGroupMembers(host, code, opts) {
    if (panel?.code === code) return refreshGroupMembers();
    unmountGroupMembers();
    const p = (panel = { host, code, seq: 0, cards: {}, data: null, ...opts });
    p.unload = (e) => { if (panelDirty() && localStorage.getItem("authToken")) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", p.unload);
    host.innerHTML = `<p class="empty">Loading…</p>`;
    host.onclick = async (e) => {
      if (e.target.closest("[data-members-retry]")) return refreshGroupMembers();
      const kind = e.target.closest("[data-members]")?.dataset.members;
      const c = kind && p.cards[kind];
      if (!c || c.busy) return;
      if (e.target.closest("[data-members-cancel]")) { drawCard(p, kind, true); refreshGroupMembers(); return; }
      if (!e.target.closest("[data-members-save]") || !c.sel.changes()) return;
      const err = c.el.querySelector(".assign-error");
      c.busy = true; err.hidden = true; syncCard(c);
      try {
        const diff = c.sel.diff();
        const ids = p.save ? await p.save(diff) : (await api(membersUrl(code), "PATCH", { [kind]: diff }))[kind === "agents" ? "agent_ids" : "manager_ids"].map(Number);
        c.busy = false;
        toast(`${TITLES[kind]} updated`);
        if (panel === p && p.data) {
          p.data[kind].ids = ids;
          drawCard(p, kind, true);
          refreshGroupMembers();
        }
        p.onSaved?.();
      } catch (x) {
        c.busy = false; syncCard(c);
        err.textContent = x.message; err.hidden = false;
      }
    };
    return refreshGroupMembers();
  }
  /** Before another editor opens, settles unsaved edits on the Members tab. */
  function settleGroupMembers() {
    if (!panel) return true;
    if (!confirmLeaveAssignDialog()) return false;
    for (const k of Object.keys(panel.cards)) if (panel.cards[k].sel.changes()) drawCard(panel, k, true);
    return true;
  }
  function unmountGroupMembers() {
    if (!panel) return;
    window.removeEventListener("beforeunload", panel.unload);
    panel.host.onclick = null;
    panel.host.innerHTML = "";
    panel = null;
  }

  /** Lets an admin choose the groups of one agent or manager. */
  async function openMemberGroupsDialog(kind, person, onSaved) {
    try {
      const groups = await api("/api/groups");
      const key = kind === "agents" ? "agent_ids" : "manager_ids";
      openAssignDialog({
        title: `Groups for ${person.username || person.phone}`, subtitle: `${person.phone || ""} · Tick to add, untick to remove.`,
        items: groups.map(groupItem), noun: "group",
        selected: groups.filter((g) => (g[key] || []).map(Number).includes(Number(person.id))).map((g) => g.code),
        save: async (delta) => {
          await api(`/api/${kind}/${person.id}/groups`, "PATCH", delta);
          toast(`Groups updated for ${person.username || person.phone}`);
          onSaved?.();
        },
      });
    } catch (x) { toast(x.message, "error"); }
  }

  const out = { personItem, groupItem, filterAssignItems, createSelection, assignRowHtml, mountAssignPicker, getAssignPicker,
    openAssignDialog, closeAssignDialog, confirmLeaveAssignDialog, mountGroupMembers, mountMemberGroups, refreshGroupMembers, unmountGroupMembers, settleGroupMembers, openMemberGroupsDialog };
  if (typeof module !== "undefined" && module.exports) module.exports = out;
  else Object.assign(root, out);
})(typeof window !== "undefined" ? window : globalThis);
