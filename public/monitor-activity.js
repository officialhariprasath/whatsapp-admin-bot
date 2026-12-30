/** Message Monitor activity: captured messages, their history, cutoff times and disconnections. */
(function () {
  const TZ = "Asia/Kolkata";
  const TYPE = { message: "New", edit: "Edited", delete: "Deleted", unreadable: "Unreadable" };
  const TIMING = { before: "Before cutoff", after: "After cutoff", late: "Received late", unknown: "Time unknown", none: "No cutoff set" };
  const TIMING_HELP = {
    before: "This change was made and received before the cutoff.",
    after: "WhatsApp recorded this change after the cutoff. Review it before drawing conclusions.",
    late: "WhatsApp recorded this change before the cutoff, but the monitor received it after the cutoff.",
    unknown: "The monitor does not have reliable times to compare this change with a cutoff.",
    none: "This group had no cutoff time when the message was captured.",
  };
  const KIND = { image: "Photo", video: "Video", audio: "Audio", document: "Document", sticker: "Sticker", location: "Location", contact: "Contact", poll: "Poll", event: "Event", other: "Other message" };
  const REASON = { lost: "Connection lost", restart: "Server or monitor restarted", logged_out: "Logged out from WhatsApp", manual: "Disconnected manually", stopped: "Connection stopped" };
  const MAX_CUTOFFS = 24;
  const MAX_NAME = 40;
  const PRESET = ["13:00", "15:00", "18:00", "20:00"];
  const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

  const timeFmt = new Intl.DateTimeFormat("en-IN", { timeZone: TZ, day: "numeric", month: "short", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
  const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
  const fmtTime = (v) => (v ? timeFmt.format(new Date(v)) : "Unknown");
  const today = (now = Date.now()) => dayFmt.format(new Date(now));

  function fmtCutoff(c) {
    const [h, m] = c.split(":").map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  }

  const defaultSessionName = (c) => fmtCutoff(c).replace(":00 ", " ");
  /** IST clock time of a timestamp, as HH:MM. */
  const clock = (v) => new Date(new Date(v).getTime() + 330 * 60000).toISOString().slice(11, 16);
  const sessionLabel = (e) => e.session || (e.cutoffAt ? defaultSessionName(clock(e.cutoffAt)) : "");
  const groupSessions = (g) => (g.sessions || (g.cutoffs || []).map((cutoff) => ({ name: "", cutoff }))).map((s) => ({ name: s.name || "", cutoff: s.cutoff }));

  function sessionSummary(g) {
    return groupSessions(g)
      .map((s) => (s.name && s.name !== defaultSessionName(s.cutoff) ? `${s.name} (until ${fmtCutoff(s.cutoff)})` : defaultSessionName(s.cutoff)))
      .join(", ");
  }

  /** Each session starts when the one before it ends. */
  function sessionRows(cutoffs) {
    const list = [...new Set(cutoffs.filter((c) => HHMM.test(c || "")))].sort();
    return list.map((cutoff, i) => ({ cutoff, start: i ? fmtCutoff(list[i - 1]) : `${fmtCutoff(list[list.length - 1])} (previous day)` }));
  }

  function checkSessions(list) {
    if (list.length > MAX_CUTOFFS) return `A group can have at most ${MAX_CUTOFFS} sessions.`;
    const seen = new Set();
    for (const s of list) {
      if (!HHMM.test(s.cutoff || "")) return "Choose an end time for every session.";
      if (seen.has(s.cutoff)) return `Two sessions end at ${fmtCutoff(s.cutoff)}. Give each session its own end time.`;
      if ((s.name || "").trim().length > MAX_NAME) return `Session names can have at most ${MAX_NAME} characters.`;
      seen.add(s.cutoff);
    }
    return "";
  }

  function alertText(n) {
    if (!n) return "";
    return n === 1 ? "1 change was made after its session ended." : `${n} changes were made after their sessions ended.`;
  }

  function person(p) {
    if (!p) return "Unknown sender";
    const label = [p.name, p.phone].filter(Boolean).join(" · ");
    if (p.me) return `${label || "Monitoring number"} (you)`;
    return label || "Unknown sender";
  }

  function body(kind, text) {
    const tag = KIND[kind] ? `[${KIND[kind]}]` : "";
    return [tag, text || ""].filter(Boolean).join(" ") || "(empty message)";
  }

  function duration(a, b) {
    const s = Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
  }

  function query(f, before) {
    const q = new URLSearchParams();
    for (const k of ["group", "date", "sender", "type"]) if (f[k] && f[k].trim()) q.set(k, f[k].trim());
    if (f.after) q.set("after", "1");
    if (before) q.set("before", before);
    return q.toString();
  }

  function addCutoff(list, value) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value || "")) return { list, error: "Choose a time first." };
    if (list.includes(value)) return { list, error: `${fmtCutoff(value)} is already added.` };
    if (list.length >= MAX_CUTOFFS) return { list, error: `A group can have at most ${MAX_CUTOFFS} cutoff times.` };
    return { list: [...list, value].sort(), error: "" };
  }

  /** Live groups win for names; stored groups supply cutoffs and keep history reachable while offline. */
  function mergeGroups(live, stored, liveLoaded) {
    const byId = new Map((stored || []).map((g) => [g.id, g]));
    const out = (live || []).map((g) => ({ ...g, active: true, cutoffs: byId.get(g.id)?.cutoffs || [], sessions: byId.get(g.id)?.sessions, saved: byId.has(g.id) }));
    const seen = new Set(out.map((g) => g.id));
    for (const g of stored || []) {
      if (!seen.has(g.id)) out.push({ ...g, active: liveLoaded ? false : g.active, saved: true });
    }
    return out;
  }

  const api = { fmtTime, fmtCutoff, today, person, body, duration, query, addCutoff, mergeGroups, defaultSessionName, sessionLabel, sessionSummary, sessionRows, checkSessions, alertText };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
    return;
  }

  const $ = (id) => document.getElementById(id);
  const visible = () => $("tab-msgmonitor")?.classList.contains("active");
  let overview = { groups: [], gaps: [] };
  let items = [];
  let next = null;
  let pages = 0;
  let seq = 0;
  let loading = 0;
  let timer = null;
  let debounce = null;
  let feedKey = "";
  let gapKey = "";
  let optionKey = "";
  let started = false;
  let autoDay = ""; // the default date filter follows the calendar until someone picks another day
  let blocked = false;
  let opener = null;
  let modalSeq = 0;
  let onGroups = () => {};

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function chip(text, tone) {
    const c = el("span", "chip monitor-chip", text);
    if (tone) c.dataset.tone = tone;
    return c;
  }
  const typeChip = (e) => chip(e.type === "delete" && e.byAdmin ? "Deleted by admin" : TYPE[e.type] || e.type, e.type);
  const timingChip = (e) => (e.timing ? chip(TIMING[e.timing] || e.timing, e.timing) : null);

  async function call(route, opts = {}) {
    const headers = { "x-auth-token": localStorage.getItem("authToken") || "" };
    if (opts.body) headers["Content-Type"] = "application/json";
    const res = await fetch(`/api/monitor${route}`, { method: opts.method || "GET", headers, body: opts.body && JSON.stringify(opts.body), cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const msg = res.status === 401 ? "Your session expired. Please log in again." : data.error || "Could not load message history. Try again.";
    throw Object.assign(new Error(msg), { status: res.status });
  }

  const filters = () => ({
    group: $("monitorFGroup").value,
    date: $("monitorFDate").value,
    sender: $("monitorFSender").value,
    type: $("monitorFType").value,
    after: $("monitorFAfter").checked,
  });

  function note(text) {
    $("monitorActivityNote").textContent = text || "";
    $("monitorActivityNote").hidden = !text;
  }

  function empty(box, icon, text) {
    box.className = "empty-state monitor-empty";
    const i = el("i", `fa-solid ${icon}`);
    i.setAttribute("aria-hidden", "true");
    box.replaceChildren(i, el("p", "", text));
  }

  function content(e) {
    const box = el("span", "monitor-body");
    const change = e.type === "edit" || e.type === "delete";
    if (e.type === "message") box.append(el("span", "monitor-text", body(e.kind, e.text)));
    else if (e.type === "unreadable") box.append(el("span", "monitor-missing", "WhatsApp delivered this message, but the monitor could not read it."));
    else if (change) {
      if (e.linked) box.append(el("del", "monitor-text monitor-old", body(e.kind, e.previous)));
      else box.append(el("span", "monitor-missing", "Original message was not captured."));
      if (e.type === "edit") {
        box.append(e.text === null ? el("span", "monitor-missing", "The new text could not be read.") : el("ins", "monitor-text monitor-new", body(e.kind, e.text)));
      }
    }
    return box;
  }

  function row(e) {
    const li = el("li");
    const b = el("button", "monitor-item");
    b.type = "button";
    b.dataset.id = e.id;
    if (e.timing === "after") b.dataset.flag = "1";
    const head = el("span", "monitor-item-head");
    head.append(typeChip(e));
    const t = timingChip(e);
    if (t) head.append(t);
    const session = sessionLabel(e);
    if (session) head.append(chip(`${session} session`, "session"));
    if (e.edited) head.append(chip("Later edited", "muted"));
    if (e.deleted) head.append(chip("Later deleted", "muted"));
    if (e.offline) head.append(chip("Delivered after reconnect", "muted"));
    head.append(el("span", "monitor-time", fmtTime(e.at || e.receivedAt)));
    const meta = el("span", "monitor-meta");
    meta.append(el("strong", "", person(e.sender)), el("span", "", ` in ${e.groupName}`));
    if (e.byAdmin && e.author) meta.append(el("span", "", ` · message by ${person(e.author)}`));
    b.append(head, meta, content(e));
    if (e.timing === "after" && e.cutoffAt) b.append(el("span", "monitor-late", `${e.type === "delete" ? "Deleted" : "Edited"} after the ${session} session ended (${fmtTime(e.cutoffAt)})`));
    li.append(b);
    return li;
  }

  function renderFeed() {
    const f = filters();
    const key = JSON.stringify([items, f]);
    $("monitorMoreBox").hidden = !next;
    if (key === feedKey) return;
    feedKey = key;
    const box = $("monitorActivityList");
    if (!items.length) {
      if (!query(f)) return empty(box, "fa-inbox", "No messages captured yet. New, edited and deleted group messages will show up here.");
      if (f.date === today() && !query({ ...f, date: "" })) return empty(box, "fa-inbox", "No messages captured today. New, edited and deleted group messages will show up here.");
      return empty(box, "fa-inbox", "No activity matches these filters.");
    }
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    const ul = el("ul");
    ul.append(...items.map(row));
    box.className = "monitor-feed";
    box.replaceChildren(ul);
    if (focused) box.querySelector(`[data-id="${focused}"]`)?.focus({ preventScroll: true });
  }

  function renderCounts(c) {
    if (!c) return;
    $("monitorStatMessages").textContent = c.messages;
    $("monitorStatEdits").textContent = c.edits;
    $("monitorStatDeletes").textContent = c.deletes;
    $("monitorFlagCount").textContent = c.after ? `${c.after} change${c.after === 1 ? "" : "s"} after cutoff` : "Times in IST";
    $("monitorFlagCount").dataset.flag = c.after ? "1" : "";
    const text = alertText(c.after);
    if ($("monitorAlertText").textContent !== text) $("monitorAlertText").textContent = text;
    $("monitorAlert").hidden = !text;
    $("monitorAlertBtn").textContent = $("monitorFAfter").checked ? "Show all activity" : "View alerts";
  }

  function renderOverview() {
    const okey = JSON.stringify(overview.groups.map((g) => [g.id, g.name]));
    if (okey !== optionKey) {
      optionKey = okey;
      const sel = $("monitorFGroup");
      const keep = sel.value;
      sel.replaceChildren(new Option("All groups", ""), ...overview.groups.map((g) => new Option(g.name, g.id)));
      sel.value = keep;
      if (sel.value !== keep) sel.value = "";
    }
    const gkey = JSON.stringify(overview.gaps);
    if (gkey === gapKey) return;
    gapKey = gkey;
    const box = $("monitorGapList");
    if (!overview.gaps.length) return box.replaceChildren(el("p", "monitor-help monitor-pad", "No disconnections recorded."));
    const ul = el("ul", "monitor-gaps");
    for (const g of overview.gaps) {
      const li = el("li");
      const head = el("div", "monitor-item-head");
      head.append(el("strong", "", REASON[g.reason] || "Disconnected"), g.endedAt ? chip(duration(g.startedAt, g.endedAt), "muted") : chip("Ongoing", "after"));
      li.append(head, el("small", "", g.endedAt ? `${fmtTime(g.startedAt)} to ${fmtTime(g.endedAt)}` : `Since ${fmtTime(g.startedAt)}`));
      ul.append(li);
    }
    box.replaceChildren(ul);
  }

  function failed(err) {
    if (err.status === 403 || err.status === 401) {
      blocked = true;
      overview = { groups: [], gaps: [] };
      renderOverview();
      renderCounts({ messages: 0, edits: 0, deletes: 0, after: 0 });
      $("monitorFlagCount").textContent = "";
      items = [];
      next = null;
      feedKey = "";
      $("monitorFilters").hidden = true;
      $("monitorMoreBox").hidden = true;
      note("");
      return empty($("monitorActivityList"), "fa-lock", err.message);
    }
    note(err instanceof TypeError ? "Could not reach the server. Retrying…" : err.message);
    if (!items.length) {
      feedKey = "";
      empty($("monitorActivityList"), "fa-triangle-exclamation", "Message activity is unavailable right now.");
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (!blocked && visible()) timer = setTimeout(() => (document.hidden ? schedule() : load(true)), 8000);
  }

  async function load(background = false) {
    clearTimeout(timer);
    const mine = ++seq;
    loading = mine;
    if (autoDay && autoDay !== today()) {
      if ($("monitorFDate").value === autoDay) {
        $("monitorFDate").value = autoDay = today();
        pages = 0;
      }
      autoDay = today();
    }
    // Keep older pages in place while someone is reading them.
    const keep = background && pages > 1;
    try {
      const [ov, feed] = await Promise.all([call("/overview"), keep ? call(`/activity?${query(filters())}&limit=1`) : call(`/activity?${query(filters())}`)]);
      if (mine !== seq) return;
      overview = ov;
      blocked = false;
      $("monitorFilters").hidden = false;
      renderOverview();
      onGroups();
      if (keep) renderCounts(feed.counts);
      else if (feed) {
        items = feed.items;
        next = feed.next;
        pages = 1;
        renderCounts(feed.counts);
        renderFeed();
      }
      note("");
    } catch (err) {
      if (mine !== seq) return;
      failed(err);
    }
    loading = 0;
    schedule();
  }

  async function more() {
    if (!next) return;
    const mine = ++seq;
    loading = mine;
    const btn = $("monitorMore");
    btn.disabled = true;
    try {
      const feed = await call(`/activity?${query(filters(), next)}`);
      if (mine !== seq) return;
      const had = new Set(items.map((i) => i.id));
      const added = feed.items.filter((i) => !had.has(i.id));
      items = items.concat(added);
      next = feed.next;
      pages += 1;
      renderFeed();
      if (added[0]) $("monitorActivityList").querySelector(`[data-id="${added[0].id}"]`)?.focus({ preventScroll: true });
    } catch (err) {
      if (mine === seq) failed(err);
    } finally {
      btn.disabled = false;
      if (loading === mine) loading = 0;
      schedule();
    }
  }

  function refilter() {
    clearTimeout(debounce);
    pages = 0;
    load();
  }

  // Popup shared by message history and cutoff settings.
  const isOpen = () => $("monitorDetailModal").classList.contains("show");
  function openModal(title, from) {
    opener = from;
    $("monitorDetailTitle").textContent = title;
    $("monitorDetailBody").replaceChildren(el("p", "monitor-help", "Loading…"));
    $("monitorDetailModal").classList.add("show");
    $("monitorDetailClose").focus();
    return ++modalSeq;
  }
  function closeModal() {
    if (!isOpen()) return;
    modalSeq += 1;
    $("monitorDetailModal").classList.remove("show");
    let target = opener;
    if (target && !target.isConnected) {
      const { id, group } = target.dataset;
      target = id ? document.querySelector(`#monitorActivityList [data-id="${id}"]`) : [...document.querySelectorAll("[data-group]")].find((n) => n.dataset.group === group);
    }
    target?.focus({ preventScroll: true });
  }

  function fact(dl, label, value) {
    dl.append(el("dt", "", label), el("dd", "", value));
  }

  function renderHistory(h) {
    const out = [];
    const first = h.original || h.events[0];
    const dl = el("dl", "monitor-facts");
    fact(dl, "Group", h.groupName);
    if (h.original) {
      fact(dl, "Sent by", person(h.original.sender));
      if (h.original.cutoffAt) fact(dl, "Session", sessionLabel(h.original));
      fact(dl, "Cutoff", h.original.cutoffAt ? fmtTime(h.original.cutoffAt) : h.original.timing === "unknown" ? "Unknown" : "No cutoff set");
    }
    out.push(dl);
    if (!h.original && first?.type !== "unreadable") {
      out.push(el("p", "monitor-note", "The original message was not captured. It may have been sent before monitoring started or while the monitor was disconnected."));
    }
    const ol = el("ol", "monitor-timeline");
    for (const e of h.events) {
      const li = el("li");
      if (e.timing === "after") li.dataset.flag = "1";
      const head = el("div", "monitor-item-head");
      head.append(e.type === "message" ? chip("Original", "message") : typeChip(e));
      const t = timingChip(e);
      if (t) head.append(t);
      li.append(head);
      if (e.type === "edit" || e.type === "delete") li.append(el("p", "monitor-meta", `By ${person(e.sender)}`));
      if (e.type === "unreadable") li.append(el("p", "monitor-meta", `From ${person(e.sender)}`));
      li.append(content(e));
      const times = el("dl", "monitor-facts monitor-facts--small");
      fact(times, "WhatsApp time", fmtTime(e.at));
      fact(times, "Received", fmtTime(e.receivedAt) + (e.offline ? " (delivered after reconnect)" : ""));
      li.append(times);
      if (TIMING_HELP[e.timing] && e.type !== "message") li.append(el("p", "monitor-help", TIMING_HELP[e.timing]));
      ol.append(li);
    }
    out.push(ol);
    if (h.original && h.events.length === 1) out.push(el("p", "monitor-help", "This message has not been edited or deleted."));
    $("monitorDetailBody").replaceChildren(...out);
  }

  async function showHistory(id, from) {
    const mine = openModal("Message history", from);
    try {
      const h = await call(`/activity/${encodeURIComponent(id)}`);
      if (mine === modalSeq) renderHistory(h);
    } catch (err) {
      if (mine === modalSeq) $("monitorDetailBody").replaceChildren(el("p", "monitor-note", err.message));
    }
  }

  function button(text, cls, onclick) {
    const b = el("button", cls, text);
    b.type = "button";
    b.onclick = onclick;
    return b;
  }

  function showCutoffs(group, from) {
    const mine = openModal("Sessions", from);
    let list = groupSessions(group);
    let views = [];
    const form = el("form", "monitor-cutoffs");
    form.noValidate = true;
    const table = el("div", "monitor-sessions");
    const err = el("p", "monitor-note");
    err.setAttribute("role", "alert");
    err.hidden = true;
    const say = (t) => {
      err.textContent = t;
      err.hidden = !t;
    };
    const cell = (label, node) => {
      const c = el("div", "monitor-session-cell");
      const l = el("span", "monitor-session-label", label);
      l.setAttribute("aria-hidden", "true");
      c.append(l, node);
      return c;
    };

    // Rows stay where they are while being edited, so typing a time never moves focus.
    function refresh() {
      const starts = new Map(sessionRows(list.map((s) => s.cutoff)).map((r) => [r.cutoff, r.start]));
      list.forEach((s, i) => {
        const v = views[i];
        const valid = HHMM.test(s.cutoff);
        v.start.textContent = starts.get(s.cutoff) || "–";
        v.name.placeholder = valid ? defaultSessionName(s.cutoff) : "Name";
        const which = s.name.trim() || (valid ? defaultSessionName(s.cutoff) : `session ${i + 1}`);
        v.x.setAttribute("aria-label", `Remove ${which}`);
      });
      add.disabled = list.length >= MAX_CUTOFFS;
    }

    function draw() {
      views = [];
      if (!list.length) {
        table.replaceChildren(el("p", "monitor-help", "No sessions yet. Add one or use the standard times."));
        return refresh();
      }
      const head = el("div", "monitor-session-row monitor-session-head");
      head.setAttribute("aria-hidden", "true");
      head.append(el("span", "", "Session"), el("span", "", "Starts"), el("span", "", "Ends (cutoff)"), el("span"));
      table.replaceChildren(head);
      list.forEach((s, i) => {
        const r = el("div", "monitor-session-row");
        r.setAttribute("role", "group");
        r.setAttribute("aria-label", `Session ${i + 1}`);
        const name = el("input");
        name.type = "text";
        name.maxLength = MAX_NAME;
        name.autocomplete = "off";
        name.value = s.name;
        name.setAttribute("aria-label", `Session ${i + 1} name`);
        name.oninput = () => {
          s.name = name.value;
          refresh();
        };
        const start = el("span", "monitor-session-start");
        const end = el("input");
        end.type = "time";
        end.value = s.cutoff;
        end.setAttribute("aria-label", `Session ${i + 1} end time`);
        end.oninput = end.onchange = () => {
          s.cutoff = end.value;
          say("");
          refresh();
        };
        const x = button("×", "monitor-session-x", () => {
          list.splice(i, 1);
          say("");
          draw();
          (views[Math.min(i, views.length - 1)]?.x || add).focus();
        });
        views.push({ name, start, end, x });
        const startCell = cell("Starts", start);
        startCell.prepend(el("span", "monitor-sr", "Starts "));
        r.append(cell("Session", name), startCell, cell("Ends (cutoff)", end), x);
        table.append(r);
      });
      refresh();
    }

    const add = button("Add session", "btn btn-secondary btn-sm", () => {
      list.push({ name: "", cutoff: "" });
      say("");
      draw();
      views[views.length - 1].end.focus();
    });
    const preset = button("Use 1, 3, 6 and 8 PM", "btn btn-secondary btn-sm", () => {
      list = PRESET.map((cutoff) => ({ name: "", cutoff }));
      say("");
      draw();
    });
    const tools = el("div", "monitor-cutoff-add");
    tools.append(add, preset);

    const actions = el("div", "monitor-cutoff-actions");
    const view = button("View activity", "btn btn-secondary", () => {
      closeModal();
      $("monitorFGroup").value = group.id;
      refilter();
      $("monitorFGroup").focus();
    });
    const save = el("button", "btn btn-primary", "Save");
    save.type = "submit";
    actions.append(view, save);
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (save.disabled) return;
      const problem = checkSessions(list);
      say(problem);
      if (problem) {
        const bad = list.findIndex((s, i) => !HHMM.test(s.cutoff) || list.findIndex((o) => o.cutoff === s.cutoff) < i);
        views[bad]?.end.focus();
        return;
      }
      save.disabled = true;
      try {
        const sessions = list.map((s) => ({ name: s.name.trim(), cutoff: s.cutoff }));
        const r = await call(`/groups/${encodeURIComponent(group.id)}/cutoffs`, { method: "PUT", body: { sessions } });
        const g = overview.groups.find((x) => x.id === group.id);
        if (g) Object.assign(g, { cutoffs: r.cutoffs, sessions: r.sessions });
        onGroups();
        if (mine === modalSeq) closeModal();
        if (typeof showToast === "function") showToast(r.applied ? `Sessions saved and applied to ${r.applied} recent message${r.applied === 1 ? "" : "s"}` : "Sessions saved");
        refilter();
      } catch (e2) {
        say(e2 instanceof TypeError ? "Could not reach the server. Try again." : e2.message);
        save.disabled = false;
      }
    };
    draw();
    form.append(
      el("p", "monitor-conn-text", group.name),
      el("p", "monitor-help", "A message stays in the session it was first sent in. Editing or deleting it after that session ends raises an alert. Each session starts when the previous one ends. All times are IST."),
      table,
      tools,
      err,
      el("p", "monitor-help", group.cutoffs.length ? "Changes apply to messages captured from now on. Earlier messages keep their session." : "These sessions also apply to messages from the last 3 days that had none."),
      actions
    );
    $("monitorDetailBody").replaceChildren(form);
    (views[0]?.name || add).focus();
  }

  document.addEventListener("click", (e) => {
    if (e.target.id === "monitorDetailModal" || e.target.closest?.("#monitorDetailClose")) return closeModal();
    const item = e.target.closest?.("#monitorActivityList [data-id]");
    if (item) return showHistory(item.dataset.id, item);
    if (e.target.closest?.("#monitorMore")) return more();
    if (e.target.closest?.("#monitorAlertBtn")) {
      const box = $("monitorFAfter");
      box.checked = !box.checked;
      if (box.checked) $("monitorFType").value = "";
      $("monitorAlertBtn").textContent = box.checked ? "Show all activity" : "View alerts";
      refilter();
      if (box.checked) $("monitorActivityList").scrollIntoView({ block: "start" });
      return;
    }
    if (e.target.closest?.("#monitorFClear")) {
      for (const id of ["monitorFGroup", "monitorFDate", "monitorFSender", "monitorFType"]) $(id).value = "";
      $("monitorFAfter").checked = false;
      refilter();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (!isOpen()) return;
    if (e.key === "Escape") return closeModal();
    if (e.key !== "Tab") return;
    const modal = $("monitorDetailModal");
    const all = [...modal.querySelectorAll("button, input")].filter((n) => !n.disabled);
    const first = all[0];
    const last = all[all.length - 1];
    const inside = modal.contains(document.activeElement);
    if (e.shiftKey && (document.activeElement === first || !inside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
      e.preventDefault();
      first.focus();
    }
  });
  const form = $("monitorFilters");
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    refilter();
  });
  form.addEventListener("change", (e) => e.target.id !== "monitorFSender" && refilter());
  $("monitorFSender").addEventListener("input", () => {
    clearTimeout(debounce);
    debounce = setTimeout(refilter, 350);
  });

  window.monitorActivity = {
    load(background = false) {
      if (background && started) return blocked || loading ? Promise.resolve() : load(true);
      if (!started) {
        started = true;
        $("monitorFDate").value = today();
      }
      blocked = false;
      return load();
    },
    groups: (live, loaded) => mergeGroups(live, overview.groups, loaded),
    onGroups: (fn) => (onGroups = fn),
    showCutoffs,
    fmtCutoff,
    sessionSummary,
  };
})();
