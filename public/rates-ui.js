// Shared editor for ticket rates, prizes and price ranges (organisation default and per group).
(function (root) {
  const LABELS = {
    rate: "Rate", boxRate: "Box rate", minPrice: "minimum accepted price", maxPrice: "maximum accepted price",
    win: "Full win", fullWin: "Full win", abcWin: "Last 3", bcWin: "Last 2", cWin: "Last 1",
  };
  const FAMILIES = [["3D_10", "3D_25", "3D_30", "3D_60"], ["4D_20", "4D_60", "4D_100"]];

  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const bandName = (b) => b;
  const boxKey = (b) => b.replace("_", "_Box");
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  function read(cfg, field) {
    const [kind, k, p] = field.split(".");
    return kind === "rates" ? cfg?.rates?.[k] : cfg?.prizes?.[k]?.[p];
  }
  function write(cfg, field, v) {
    const [kind, k, p] = field.split(".");
    if (kind === "rates") cfg.rates[k] = v;
    else (cfg.prizes[k] = cfg.prizes[k] || {})[p] = v;
  }
  function fieldInfo(field) {
    const [kind, k, p] = field.split(".");
    if (kind === "rates") {
      const box = k.includes("_Box");
      return { band: k.replace("_Box", "_"), label: box ? LABELS.boxRate : LABELS.rate, max: 1000000 };
    }
    return { band: k, label: LABELS[p] || p, max: p === "minPrice" || p === "maxPrice" ? 1000000 : 1000000000 };
  }
  function parse(raw, max) {
    const s = String(raw ?? "").trim();
    if (!s || s.length > 32 || !/^(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
    const n = Number(s);
    return n <= max ? Math.round(n * 1e6) / 1e6 : null;
  }

  /** `state.defaults` present means per-group mode; otherwise the organisation default. */
  function createRatesDraft(state) {
    const isGroup = Boolean(state.defaults);
    const fields = {};
    const add = (f) => {
      const saved = read(state.effective, f);
      const wasCustom = isGroup && read(state.overrides, f) !== undefined;
      fields[f] = { saved, def: isGroup ? read(state.defaults, f) : saved, wasCustom, custom: wasCustom, value: String(saved) };
    };
    Object.keys(state.effective.rates).forEach((k) => add(`rates.${k}`));
    Object.entries(state.effective.prizes).forEach(([b, props]) => Object.keys(props).forEach((p) => add(`prizes.${b}.${p}`)));
    return { isGroup, fields, prizes: state.effective.prizes, rates: state.effective.rates };
  }

  function setRatesField(d, f, value) {
    const x = d.fields[f];
    if (!x) return;
    x.value = String(value);
    if (d.isGroup) x.custom = parse(x.value, fieldInfo(f).max) !== x.def || (x.wasCustom && x.def === x.saved);
  }
  function resetRatesField(d, f) {
    const x = d.fields[f];
    if (!x) return;
    x.value = String(x.def);
    x.custom = false;
  }
  const isRatesFieldCustom = (d, f) => Boolean(d.fields[f]?.custom);

  function buildRatesPatch(d) {
    const patch = { rates: {}, prizes: {} };
    const errors = [];
    const bad = new Set();
    const vals = {};
    let changes = 0;
    for (const [f, x] of Object.entries(d.fields)) {
      const info = fieldInfo(f);
      const n = x.value === String(x.saved) && (!d.isGroup || x.custom === x.wasCustom) ? x.saved : parse(x.value, info.max);
      if (n === null) {
        errors.push(`${bandName(info.band)} ${info.label}: enter a number from 0 to ${info.max.toLocaleString("en-IN")}`);
        bad.add(f);
        continue;
      }
      vals[f] = n;
      if (d.isGroup && !x.custom) {
        if (x.wasCustom) { write(patch, f, null); changes++; }
      } else if (n !== x.saved || (d.isGroup && !x.wasCustom)) {
        write(patch, f, n);
        changes++;
      }
    }
    const range = (b) => [vals[`prizes.${b}.minPrice`], vals[`prizes.${b}.maxPrice`]];
    const mark = (b) => { bad.add(`prizes.${b}.minPrice`); bad.add(`prizes.${b}.maxPrice`); };
    // Only check ranges when one was edited, matching the server.
    const rangesTouched = Object.values(patch.prizes).some((b) => "minPrice" in b || "maxPrice" in b);
    const ok = (b) => rangesTouched && range(b).every((v) => v !== undefined);
    for (const b of Object.keys(d.prizes)) {
      const [lo, hi] = range(b);
      if (ok(b) && lo > hi) { errors.push(`${bandName(b)}: minimum price is higher than maximum price`); mark(b); }
    }
    for (const fam of FAMILIES) {
      const s = fam.filter(ok).sort((a, b) => range(a)[0] - range(b)[0]);
      for (let i = 1; i < s.length; i++) {
        if (range(s[i])[0] <= range(s[i - 1])[1]) {
          errors.push(`${bandName(s[i - 1])} and ${bandName(s[i])} price ranges overlap`);
          mark(s[i - 1]); mark(s[i]);
        }
      }
    }
    return { patch, changes, errors, badFields: [...bad] };
  }

  const COLS = ["Ticket", "Accepted price", "Rate", "Box rate", "Full win", "Last 3", "Last 2", "Last 1"];
  const fmt = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 6 });
  const NONE = `<span class="rates-none" aria-label="Not applicable">–</span>`;

  function cellsFor(d, b) {
    const p = d.prizes[b];
    const f = (k) => (k in p ? `prizes.${b}.${k}` : null);
    const box = `rates.${boxKey(b)}`;
    return [[`prizes.${b}.minPrice`, `prizes.${b}.maxPrice`], [`rates.${b}`], [b.includes("_") && d.fields[box] ? box : null],
      [f("win") || f("fullWin")], [f("abcWin")], [f("bcWin")], [f("cWin")]];
  }

  function tableHtml(d, cell, cls) {
    return `<div class="table-responsive rates-table-wrap"><table class="data-table rates-table ${cls}">
      <thead><tr>${COLS.map((c) => `<th scope="col">${c}</th>`).join("")}</tr></thead>
      <tbody>${Object.keys(d.prizes).map((b) => `<tr data-band="${esc(b)}"><th scope="row">${esc(b)}</th>${cellsFor(d, b)
        .map((fs, i) => `<td${i === 0 ? ' class="rates-range-cell"' : ""}>${fs[0] ? cell(fs) : NONE}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }

  function viewValue(d, f) {
    const x = d.fields[f];
    return x.custom ? `<span class="is-custom" title="Default: ${esc(fmt(x.def))}">${esc(fmt(x.saved))}</span>` : esc(fmt(x.saved));
  }
  const renderRatesTableHtml = (d) => tableHtml(d, (fs) => fs.map((f) => viewValue(d, f)).join("–"), "is-view");

  function fieldHtml(d, f) {
    const x = d.fields[f];
    const info = fieldInfo(f);
    const name = esc(`${info.band} ${info.label}`);
    return `<span class="rates-field${x.custom ? " is-custom" : ""}" data-wrap="${esc(f)}">
      <input class="input input-sm" type="text" inputmode="decimal" autocomplete="off" maxlength="20"
        data-field="${esc(f)}" value="${esc(x.value)}" aria-label="${name}" title="${name}">
      ${d.isGroup ? `<button type="button" class="rates-reset" data-reset-field="${esc(f)}" ${x.custom ? "" : "hidden"} title="Use default (${esc(fmt(x.def))})" aria-label="Reset ${name} to default ${esc(fmt(x.def))}"><i class="fa-solid fa-rotate-left" aria-hidden="true"></i> ${esc(fmt(x.def))}</button>` : ""}
    </span>`;
  }
  const renderRatesEditorHtml = (d) =>
    tableHtml(d, (fs) => (fs.length > 1 ? `<span class="rates-range">${fieldHtml(d, fs[0])}<span aria-hidden="true">–</span>${fieldHtml(d, fs[1])}</span>` : fieldHtml(d, fs[0])), "is-edit");

  function renderCustomGroupsHtml(list) {
    if (!list || !list.length) return `<p class="agents-settings-help">Every group follows these defaults. To customise one, open the group and choose Rates &amp; prizes.</p>`;
    return `<ul class="rates-custom-list">${list.map((g) => `<li>
      <strong>${esc(g.group_code)}</strong><span class="rates-chip">${esc(plural(Number(g.overrideCount) || 0, "custom value"))}</span>
      <button type="button" class="btn btn-secondary btn-sm" data-open-rates="${esc(g.group_code)}">Open</button></li>`).join("")}</ul>`;
  }

  /** `/group/CODE`, `/group/CODE/rates` and the older `/group/CODE/slots`. */
  const groupView = (v) => (v === "rates" || v === "members" ? v : "slots");
  function parseGroupPath(pathname) {
    const m = /^\/group\/([^/]+)(?:\/(slots|rates|members))?\/?$/.exec(String(pathname || ""));
    if (!m) return null;
    try { return { code: decodeURIComponent(m[1]).toUpperCase(), view: groupView(m[2]) }; }
    catch { return null; }
  }
  const groupPath = (code, view) => `/group/${encodeURIComponent(code)}${groupView(view) === "slots" ? "" : "/" + view}`;

  async function request(url, method = "GET", body) {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json", "x-auth-token": localStorage.getItem("authToken") || "" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401 && typeof root.logout === "function") root.logout();
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
    return data;
  }
  const toast = (m, t) => typeof root.showToast === "function" && root.showToast(m, t);

  /** Mounts a read-only table that an Edit button unlocks. `save(patch)` and `resetAll()` return the next state. */
  function mountRatesEditor(host, state, { save, resetAll, confirmText }) {
    let draft, editing = false, busy = false, gone = false;
    const q = (s) => host.querySelector(s);
    const isDirty = () => editing && (buildRatesPatch(draft).changes > 0 ||
      Object.values(draft.fields).some((x) => x.value !== String(x.saved) && parse(x.value, 1e9) === null));

    function render(next, edit = false) {
      state = next;
      editing = edit;
      draft = createRatesDraft(next);
      const n = Object.values(draft.fields).filter((x) => x.wasCustom).length;
      const status = draft.isGroup ? `<span class="rates-chip${n ? "" : " is-default"}">${n ? plural(n, "custom value") : "Using all defaults"}</span>
          ${next.updatedBy ? `<span class="muted">Last changed by ${esc(next.updatedBy)}${next.updatedAt ? ` on ${esc(new Date(next.updatedAt).toLocaleString())}` : ""}</span>` : ""}` : "";
      if (!edit) {
        host.innerHTML = `<div class="rates-editor"><div class="rates-status">${status}<span class="rates-actions">
          ${n && resetAll ? `<button type="button" class="btn btn-secondary btn-sm" data-rates-reset-all><i class="fa-solid fa-rotate-left"></i> Reset all to default</button>` : ""}
          <button type="button" class="btn btn-primary btn-sm" data-rates-edit><i class="fa-solid fa-pen"></i> Edit rates</button></span></div>
          ${renderRatesTableHtml(draft)}
          ${n ? `<p class="rates-hint"><span class="rates-swatch"></span> Highlighted values are custom. Hover over one to see the default.</p>` : ""}</div>`;
        return;
      }
      host.innerHTML = `<form class="rates-editor" novalidate>
        <div class="rates-status">${status}</div>
        <p class="rates-hint">${draft.isGroup ? "Change only what is different for this group. Use the reset link under a value to go back to the default." : "These defaults apply to every group that has not customised the value."} Accepted price is the bet price range that selects each ticket.</p>
        ${renderRatesEditorHtml(draft)}
        <div class="rates-savebar">
          <div class="rates-errors" role="alert" hidden></div>
          <span class="rates-count" aria-live="polite"></span>
          <button type="button" class="btn btn-secondary btn-sm" data-rates-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm" data-rates-save><i class="fa-solid fa-floppy-disk"></i> Save changes</button>
        </div></form>`;
      sync();
    }
    function sync(serverError) {
      const box = q(".rates-errors");
      if (!box) return;
      const r = buildRatesPatch(draft);
      const bad = new Set(r.badFields);
      host.querySelectorAll("[data-wrap]").forEach((w) => {
        const f = w.getAttribute("data-wrap");
        const x = draft.fields[f];
        w.classList.toggle("is-custom", x.custom);
        w.classList.toggle("is-invalid", bad.has(f));
        w.querySelector("input").setAttribute("aria-invalid", String(bad.has(f)));
        const rb = w.querySelector("[data-reset-field]");
        if (rb) rb.hidden = !x.custom;
      });
      const errs = serverError ? [serverError] : r.errors;
      box.hidden = !errs.length;
      box.innerHTML = errs.slice(0, 4).map((e) => `<div>${esc(e)}</div>`).join("") + (errs.length > 4 ? `<div>and ${errs.length - 4} more</div>` : "");
      q(".rates-count").textContent = r.changes ? plural(r.changes, "unsaved change") : r.errors.length ? "Fix the highlighted values" : "No unsaved changes";
      q("[data-rates-save]").disabled = busy || !r.changes || r.errors.length > 0;
      q("[data-rates-cancel]").disabled = busy;
      host.querySelectorAll("[data-field]").forEach((i) => { i.readOnly = busy; });
    }
    async function run(fn, msg) {
      busy = true; sync();
      try { const next = await fn(); busy = false; if (!gone) render(next); toast(msg); }
      catch (err) { busy = false; if (!gone) sync(err.message); toast(err.message, "error"); }
    }
    host.oninput = (e) => { const f = e.target.getAttribute?.("data-field"); if (f && editing && !busy) { setRatesField(draft, f, e.target.value); sync(); } };
    host.onclick = (e) => {
      if (busy) return;
      const rb = e.target.closest("[data-reset-field]");
      if (rb) {
        const f = rb.getAttribute("data-reset-field");
        resetRatesField(draft, f);
        const inp = rb.closest("[data-wrap]").querySelector("input");
        inp.value = draft.fields[f].value; sync(); inp.focus();
      } else if (e.target.closest("[data-rates-edit]")) { render(state, true); q("[data-field]")?.focus(); }
      else if (e.target.closest("[data-rates-cancel]")) {
        if (!isDirty() || confirm("Discard your unsaved changes?")) { render(state); q("[data-rates-edit]").focus(); }
      } else if (e.target.closest("[data-rates-reset-all]") && confirm("Remove all custom values for this group and use the defaults?")) run(resetAll, "Group now uses the default rates");
    };
    host.onsubmit = (e) => {
      e.preventDefault();
      if (!editing || busy) return;
      const r = buildRatesPatch(draft);
      if (!r.changes || r.errors.length) return;
      if (!confirm(`Save ${plural(r.changes, "change")}? ${confirmText}`)) return;
      run(() => save(r.patch), "Rates saved");
    };
    render(state);
    return { isDirty, isBusy: () => busy, destroy: () => { gone = true; }, discard: () => render(state) };
  }

  const FROZEN_NOTE = "Bills already generated keep their old values.";
  let active = null; // the group rates panel currently mounted

  function unmountGroupRates() {
    if (!active) return;
    active.editor?.destroy();
    window.removeEventListener("beforeunload", active.unload);
    active.host.oninput = active.host.onclick = active.host.onsubmit = null;
    active.host.innerHTML = "";
    active = null;
  }
  function confirmLeaveGroupRates() {
    if (active?.editor?.isBusy()) { toast("Please wait until the rates are saved.", "error"); return false; }
    if (root.confirmLeaveAssignDialog && !root.confirmLeaveAssignDialog()) return false;
    return !active?.editor?.isDirty() || confirm("You have unsaved rate changes. Leave without saving?");
  }

  async function mountGroupRates(host, code) {
    unmountGroupRates();
    const p = { host, code, editor: null };
    p.unload = (e) => { if (p.editor?.isDirty()) { e.preventDefault(); e.returnValue = ""; } };
    active = p;
    window.addEventListener("beforeunload", p.unload);
    host.innerHTML = `<p class="empty">Loading…</p>`;
    const url = `/api/groups/${encodeURIComponent(code)}/rates`;
    try {
      const state = await request(url);
      if (active !== p) return;
      p.editor = mountRatesEditor(host, state, {
        save: (patch) => request(url, "PUT", patch),
        resetAll: () => request(url, "DELETE"),
        confirmText: `New bills for ${code} will use these values. ${FROZEN_NOTE}`,
      });
    } catch (err) {
      if (active === p) host.innerHTML = `<p class="empty" role="alert">${esc(err.message)}</p>`;
    }
  }

  function shiftIsoDate(iso, days) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ""))) return "";
    const d = new Date(iso + "T00:00:00Z");
    if (isNaN(d)) return "";
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }
  const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  function syncGroupDateNav() {
    const inp = document.getElementById("groupSlotPageDate");
    if (!inp) return;
    if (!inp.value) inp.value = todayIso();
    const t = document.querySelector('[data-day-step="0"]');
    if (t) t.hidden = inp.value === todayIso();
  }
  /** Starts a slot load; the returned check is true only while it is still the latest one. */
  let loadSeq = 0, shownDay = "", dailyBtn = "";
  /** Keeps the full day button at the end of the results strip, which loads separately. */
  function placeDailyBillButton() {
    const host = document.getElementById("groupSlotsResultsBar");
    if (!host) return;
    host.querySelectorAll(".kl-daily-bill-btn").forEach((b) => b.remove());
    if (dailyBtn) (host.querySelector(".kl-slot-results-bar") || host).insertAdjacentHTML("beforeend", dailyBtn);
  }
  function setDailyBillButton(html) {
    dailyBtn = html || "";
    placeDailyBillButton();
  }
  function beginGroupSlotsLoad(code) {
    syncGroupDateNav();
    const seq = ++loadSeq;
    const inp = document.getElementById("groupSlotPageDate");
    const day = inp.value;
    if (shownDay !== code + "|" + day) {
      shownDay = code + "|" + day;
      setGroupSummary("");
      dailyBtn = "";
      document.getElementById("groupSlotsResultsBar").innerHTML = "";
    }
    return () => seq === loadSeq && inp.value === day;
  }
  function groupSlotsLoadFailed() {
    setGroupSummary("");
    dailyBtn = "";
    document.getElementById("groupSlotsResultsBar").innerHTML = "";
  }
  /** Writes the results strip only if it still belongs to the day on screen. */
  function setResultsStrip(el, day, html) {
    if (el.id === "groupSlotsResultsBar") {
      if (document.getElementById("groupSlotPageDate").value !== day) return;
      if (!html) html = `<div class="kl-slot-results-bar" role="alert"><span class="muted">Could not load draw results.</span><button type="button" class="btn btn-secondary btn-sm" onclick="reloadGroupSlotsPage()">Retry</button></div>`;
    }
    if (html) el.innerHTML = html;
    if (el.id === "groupSlotsResultsBar") placeDailyBillButton();
  }
  /** Puts the main action first in the DOM so keyboard order matches the screen. */
  function promotePrimarySlotActions(cards) {
    cards.querySelectorAll(".slot-card > .slot-card-actions").forEach((box) => {
      const inner = box.querySelector(".kl-session-actions");
      if (inner) inner.replaceWith(...inner.childNodes);
      const main = box.querySelector(".btn-primary");
      if (main) box.prepend(main);
    });
  }
  function stepGroupDate(days) {
    const inp = document.getElementById("groupSlotPageDate");
    inp.value = days ? shiftIsoDate(inp.value || todayIso(), days) : todayIso();
    if (!days) inp.focus();
    (root.reloadSubpage || root.reloadGroupSlotsPage)();
  }
  function groupSlotsSummary(slots) {
    const n = slots.length, used = slots.filter((s) => s.session).length;
    if (!n) return "No time slots";
    if (!used) return "No sessions yet \u00b7 " + plural(n, "slot");
    return `${used} of ${plural(n, "slot")} used`;
  }
  function setGroupSummary(text) {
    const el = document.getElementById("groupPageSummary");
    if (!el) return;
    if (text !== undefined) el.dataset.slots = text;
    el.textContent = document.getElementById("groupPageRates")?.hidden === false ? "Rates, prizes and price ranges"
      : document.getElementById("groupPageMembers")?.hidden === false ? "People with access to this group" : el.dataset.slots || "";
  }
  const idleSlotCardHtml = (slot) => `<article class="slot-card is-idle">
          <h4><span>${esc(slot)}</span><span class="badge badge-idle">Idle</span></h4>
          <div class="slot-card-empty"><i class="fa-regular fa-clock" aria-hidden="true"></i><strong>No session yet</strong><span>Billing starts once a session opens for this slot.</span></div>
        </article>`;
  /** Time only when it falls on the selected day; the full timestamp stays in the tooltip. */
  function slotTimeHtml(v, day) {
    const d = v ? new Date(v) : null;
    if (!d || isNaN(d)) return "—";
    const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const shown = d.toLocaleString(undefined, local === day ? { timeStyle: "short" } : { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    return `<time datetime="${d.toISOString()}" title="${esc(d.toLocaleString())}">${esc(shown)}</time>`;
  }
  const slotMetaHtml = (s, day) => {
    const row = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
    return `<dl class="slot-card-facts">${row("Messages", esc(s.message_count ?? 0))}${row("Result", s.slot_result ? `<code>${esc(s.slot_result)}</code>` : '<span class="muted">Pending</span>')}
          ${row("Started", slotTimeHtml(s.created_at, day))}${row("Ended", s.ended_at ? slotTimeHtml(s.ended_at, day) : '<span class="muted">—</span>')}
          <div class="is-wide"><dt>Owner</dt><dd>${esc(s.owner_phone || "—")}</dd></div></dl>`;
  };

  /** Switches the group page between its time slots and rates panels. */
  function showGroupView(view, code) {
    const rates = view === "rates";
    document.getElementById("groupPageSlots").hidden = view !== "slots";
    document.getElementById("groupPageRates").hidden = !rates;
    document.getElementById("groupPageMembers").hidden = view !== "members";
    document.getElementById("groupDateNav").hidden = view !== "slots";
    if (view === "members") root.showGroupMembers(document.getElementById("groupPageMembers"), code);
    else root.unmountGroupMembers();
    setGroupSummary();
    document.querySelectorAll("[data-group-view]").forEach((b) => {
      const on = b.getAttribute("data-group-view") === view;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    if (!rates) unmountGroupRates();
    else if (active?.code !== code) mountGroupRates(document.getElementById("groupPageRatesBody"), code);
  }

  async function mountDefaultRatesEditor(host, listHost) {
    try {
      const data = await request("/api/settings/rates");
      listHost.innerHTML = renderCustomGroupsHtml(data.groupOverrides);
      return mountRatesEditor(host, { effective: data.defaultConfig }, {
        save: async (patch) => ({ effective: (await request("/api/settings/rates", "PUT", patch)).config }),
        confirmText: `New bills for all groups will use these defaults, except values a group has customised. ${FROZEN_NOTE}`,
      });
    } catch (err) {
      host.innerHTML = `<p class="empty" role="alert">${esc(err.message)}</p>`;
    }
  }

  const api = { createRatesDraft, setRatesField, resetRatesField, isRatesFieldCustom, buildRatesPatch, renderRatesEditorHtml,
    renderRatesTableHtml, renderCustomGroupsHtml, groupView, parseGroupPath, groupPath, mountGroupRates, unmountGroupRates,
    confirmLeaveGroupRates, showGroupView, mountDefaultRatesEditor,
    shiftIsoDate, beginGroupSlotsLoad, groupSlotsLoadFailed, setResultsStrip, setDailyBillButton, promotePrimarySlotActions, stepGroupDate, groupSlotsSummary, setGroupSummary, idleSlotCardHtml, slotMetaHtml };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== "undefined" ? window : globalThis);
