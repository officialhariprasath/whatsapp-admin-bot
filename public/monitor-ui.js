/** Message Monitor page: links the separate monitoring WhatsApp number and lists its groups. */
(function () {
  const LABELS = {
    loading: "Checking…",
    offline: "Service unavailable",
    unavailable: "Not available",
    disconnected: "Not connected",
    connecting: "Connecting…",
    qr: "Waiting for scan",
    pairing: "Waiting for code",
    linking: "Linking…",
    connected: "Connected",
    reconnecting: "Reconnecting…",
  };
  const BUSY = ["connecting", "qr", "pairing", "linking", "reconnecting"];
  const PHONE_ERROR = "Enter a valid country code and phone number, for example +91 and 9876543210.";

  const who = (s) => (s.account ? [s.account.name, s.account.phone].filter(Boolean).join(" · ") || "WhatsApp" : "");

  function normalizePhone(input) {
    const raw = String(input || "").trim();
    const digits = /^\+?[\d\s().-]+$/.test(raw) ? raw.replace(/\D/g, "") : "";
    return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
  }

  /** Joins a country code and a local number. A number typed with a leading + is used as is. */
  function joinPhone(country, local) {
    const cc = String(country || "").trim().replace(/^\+/, "");
    const raw = String(local || "").trim();
    if (!/^[\d\s().-]+$/.test(raw.replace(/^\+/, ""))) return null;
    let digits = raw.replace(/\D/g, "");
    let full;
    if (raw.startsWith("+")) full = digits;
    else {
      if (!/^[1-9]\d{0,3}$/.test(cc)) return null;
      digits = digits.replace(/^0+/, "");
      if (cc === "91" && digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
      full = cc + digits;
    }
    if (full.startsWith("91") && !/^91[1-9]\d{9}$/.test(full)) return null;
    return normalizePhone(full);
  }

  const formatCode = (code) => (code && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code || "");

  function topbar(s) {
    switch (s.status) {
      case "connected":
        return { compact: true, label: `WhatsApp connected: ${who(s)}` };
      case "reconnecting":
        return { compact: true, label: `WhatsApp reconnecting: ${who(s) || "please wait"}` };
      case "loading":
        return { compact: true, label: "Checking WhatsApp connection" };
      case "offline":
      case "unavailable":
        return { compact: true, label: `WhatsApp monitor: ${LABELS[s.status]}` };
      case "disconnected":
        return { compact: false, label: s.account ? "Reconnect WhatsApp" : "Connect WhatsApp" };
      default:
        return { compact: false, label: s.status === "pairing" ? "Enter pairing code" : LABELS[s.status] || "Connecting…" };
    }
  }

  function describe(s) {
    switch (s.status) {
      case "disconnected":
        if (s.account) return { text: `${who(s)} is saved but not connected.`, actions: ["connect", "logout"] };
        return { text: "Link the WhatsApp number you use for monitoring.", actions: ["connect"] };
      case "connecting":
        return { text: s.pairingPhone ? "Getting a pairing code from WhatsApp…" : "Getting a QR code from WhatsApp…", actions: ["cancel"] };
      case "qr":
        return { text: "Scan this QR code with the monitoring phone.", actions: ["cancel"] };
      case "pairing":
        return { text: `Enter this code in WhatsApp for ${s.pairingPhone}.`, actions: ["cancel"] };
      case "linking":
        return { text: "Finishing the link with WhatsApp…", actions: s.account ? ["logout"] : ["cancel"] };
      case "connected":
        return { text: `Connected as ${who(s)}.`, actions: ["logout"] };
      case "reconnecting":
        return { text: `Reconnecting ${who(s) || "to WhatsApp"}…`, actions: ["logout"] };
      case "offline":
        return { text: s.error || "Could not reach the monitoring service.", actions: ["retry"] };
      case "unavailable":
        return { text: s.error || "Message Monitor is not available.", actions: [] };
      default:
        return { text: "Checking the connection…", actions: [] };
    }
  }

  function pollDelay(s) {
    if (s.status === "unavailable") return 0;
    if (BUSY.includes(s.status)) return 1500;
    if (s.status === "connected" && !s.groupsLoaded && !s.groupsError) return 1500;
    return 8000;
  }

  const api = { LABELS, describe, pollDelay, topbar, normalizePhone, joinPhone, formatCode };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
    return;
  }

  const $ = (id) => document.getElementById(id);
  let state = { status: "loading" };
  let method = window.matchMedia?.("(pointer: coarse)").matches ? "phone" : "qr";
  let timer = null;
  let pending = false;
  let actionError = "";
  let seq = 0;
  let groupsKey = "";
  let copyTimer = null;

  const visible = () => $("tab-msgmonitor")?.classList.contains("active");
  const isOpen = () => $("monitorModal").classList.contains("show");
  const qrPending = () => state.status === "qr" || (state.status === "connecting" && !state.pairingPhone);

  async function call(verb, route, payload) {
    const headers = { "x-auth-token": localStorage.getItem("authToken") || "" };
    if (payload) headers["Content-Type"] = "application/json";
    const res = await fetch(`/api/monitor${route}`, {
      method: verb,
      headers,
      body: payload ? JSON.stringify(payload) : undefined,
      cache: "no-store",
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body;
    if (res.status === 403) return { status: "unavailable", error: body.error };
    if (res.status === 401) return { status: "unavailable", error: "Your session expired. Please log in again." };
    throw Object.assign(new Error(body.error || "Request failed"), { reason: body.code === "MONITOR_OFFLINE" ? body.error : null });
  }

  function setState(next) {
    const was = state.status;
    state = next;
    if (state.pairingPhone) method = "phone";
    else if (qrPending()) method = "qr";
    if (was !== "loading" && was !== state.status && ["connected", "disconnected"].includes(state.status)) {
      setTimeout(() => visible() && window.monitorActivity.load(true), 1500);
    }
    if (state.status === "connected" && ["qr", "pairing", "linking"].includes(was) && isOpen()) {
      hideModal();
      if (typeof showToast === "function") showToast("WhatsApp connected");
    }
  }

  function groupRow(g) {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.className = "monitor-group";
    b.dataset.group = g.id;
    const name = document.createElement("span");
    name.className = "monitor-group-name";
    name.textContent = g.name;
    const count = document.createElement("small");
    count.textContent = g.active ? `${g.members} member${g.members === 1 ? "" : "s"}` : "No longer in this group";
    const cuts = document.createElement("span");
    cuts.className = "monitor-group-cuts";
    if (g.cutoffs.length) cuts.textContent = `Cutoff ${g.cutoffs.map(window.monitorActivity.fmtCutoff).join(", ")}`;
    else {
      cuts.textContent = "Set cutoff";
      cuts.dataset.empty = "1";
    }
    b.append(name, count, cuts);
    b.addEventListener("click", () => {
      if (g.saved) window.monitorActivity.showCutoffs(g, b);
      else window.monitorActivity.load().then(() => {
        const fresh = window.monitorActivity.groups([g], true).find((x) => x.id === g.id);
        if (fresh?.saved) window.monitorActivity.showCutoffs(fresh, b);
        else if (typeof showToast === "function") showToast("This group is still being saved. Try again in a moment.", "error");
      });
    });
    li.append(b);
    return li;
  }

  function renderGroups() {
    const linked = state.status === "connected" || state.status === "reconnecting";
    const live = linked ? state.groups || [] : [];
    const groups = state.status === "unavailable" ? [] : window.monitorActivity.groups(live, linked && state.groupsLoaded);
    $("monitorStatGroups").textContent = groups.filter((g) => g.active).length;
    $("monitorGroupHint").hidden = !groups.length;
    $("monitorRefresh").hidden = state.status !== "connected";
    $("monitorRefresh").disabled = pending;
    let idle = "No groups yet. They will appear here once the monitoring number is linked.";
    if (state.status === "unavailable" || state.status === "offline") idle = describe(state).text;
    else if (state.status === "disconnected" && state.message) idle = state.message;
    const key = JSON.stringify([linked, groups, state.groupsLoaded, state.groupsError, idle]);
    if (key === groupsKey) return;
    groupsKey = key;
    const box = $("monitorGroupList");
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.group : null;
    box.replaceChildren();
    if (groups.length) {
      box.className = "monitor-groups";
      const ul = document.createElement("ul");
      ul.append(...groups.map(groupRow));
      box.append(ul);
      if (focused) [...ul.querySelectorAll("button")].find((b) => b.dataset.group === focused)?.focus({ preventScroll: true });
      return;
    }
    box.className = "empty-state monitor-empty";
    const icon = document.createElement("i");
    icon.className = `fa-solid ${linked ? "fa-comments" : "fa-link-slash"}`;
    icon.setAttribute("aria-hidden", "true");
    const p = document.createElement("p");
    if (!linked) p.textContent = idle;
    else if (state.groupsError) p.textContent = state.groupsError;
    else if (!state.groupsLoaded) p.textContent = "Loading WhatsApp groups…";
    else p.textContent = "This number is not in any WhatsApp group yet. Add it to a group, then refresh.";
    box.append(icon, p);
  }

  function renderTopbar() {
    const btn = $("monitorTopBtn");
    const { compact, label } = topbar(state);
    btn.className = compact ? "icon-btn monitor-top monitor-top--compact" : "btn btn-primary btn-sm monitor-top";
    btn.dataset.state = state.status;
    btn.title = label;
    btn.setAttribute("aria-label", label);
    $("monitorTopLabel").textContent = label;
    $("monitorTopLabel").hidden = compact;
  }

  function render() {
    renderTopbar();
    const view = describe(state);
    const chip = $("monitorConnStatus");
    chip.textContent = LABELS[state.status] || state.status;
    chip.dataset.state = state.status;
    const text = $("monitorConnText");
    if (text.textContent !== view.text) text.textContent = view.text;
    const note = actionError || state.message || "";
    if ($("monitorNote").textContent !== note) $("monitorNote").textContent = note;
    $("monitorNote").hidden = !note;
    const stored = state.status !== "unavailable" && window.monitorActivity.groups([], false).length > 0;
    let groupNote = (state.groups?.length && state.groupsError) || "";
    if (stored && state.status === "offline") groupNote = describe(state).text;
    else if (stored && state.status === "disconnected") groupNote = state.message || "WhatsApp is not connected, so new messages are not being captured.";
    $("monitorGroupNote").textContent = groupNote;
    $("monitorGroupNote").hidden = !groupNote;

    const saved = state.status === "disconnected" && Boolean(state.account);
    const choosing = !saved && ["disconnected", "connecting", "qr", "pairing"].includes(state.status);
    $("monitorConnectLabel").textContent = saved ? "Reconnect" : "Show QR code";
    $("monitorLogoutLabel").textContent = saved ? "Forget this number" : "Disconnect";
    $("monitorMethods").hidden = !choosing;
    for (const b of document.querySelectorAll("[data-monitor-method]")) {
      b.setAttribute("aria-pressed", String(b.dataset.monitorMethod === method));
      b.disabled = pending;
    }

    const showQr = method === "qr" && state.status === "qr" && typeof state.qr === "string" && state.qr.startsWith("data:image/png;base64,");
    $("monitorQrBox").hidden = !showQr;
    const img = $("monitorQr");
    if (showQr && img.getAttribute("src") !== state.qr) img.src = state.qr;
    if (!showQr) img.removeAttribute("src");

    const showForm = choosing && method === "phone" && (state.status === "disconnected" || qrPending());
    $("monitorPhoneForm").hidden = !showForm;
    $("monitorPhoneSubmit").disabled = pending;
    const showCode = state.status === "pairing" && Boolean(state.pairingCode);
    $("monitorCodeBox").hidden = !showCode;
    $("monitorCode").textContent = showCode ? formatCode(state.pairingCode) : "";

    for (const btn of document.querySelectorAll("[data-monitor-action]")) {
      const action = btn.dataset.monitorAction;
      btn.hidden = !view.actions.includes(action) || (showForm && (action === "connect" || action === "cancel"));
      btn.disabled = pending;
    }
    renderGroups();
  }

  function schedule() {
    clearTimeout(timer);
    const delay = pollDelay(state);
    if (delay && visible()) timer = setTimeout(refresh, delay);
  }

  async function refresh() {
    clearTimeout(timer);
    if (!visible() || pending) return;
    if (document.hidden && state.status !== "loading" && !BUSY.includes(state.status)) return schedule();
    const mine = ++seq;
    let next;
    try {
      next = await call("GET", "/status");
    } catch (err) {
      next = { status: "offline", error: err.reason || null };
    }
    if (mine !== seq) return;
    setState(next);
    render();
    schedule();
  }

  async function act(route, payload) {
    if (pending) return;
    pending = true;
    actionError = "";
    seq += 1;
    clearTimeout(timer);
    render();
    try {
      setState(await call("POST", route, payload));
    } catch (err) {
      const msg = err.message || "Something went wrong. Try again.";
      if (route === "/groups/refresh") state = { ...state, groupsError: msg };
      else actionError = msg;
    }
    pending = false;
    render();
    schedule();
    // The popup was closed while a QR request was in flight.
    if (!isOpen() && route === "/connect" && qrPending()) act("/cancel");
  }

  function openModal() {
    actionError = "";
    $("monitorModal").classList.add("show");
    render();
    if (state.status === "disconnected" && method === "qr" && !state.message && !state.account) act("/connect");
    (method === "phone" && !$("monitorPhoneForm").hidden ? $("monitorPhone") : $("monitorClose")).focus();
  }

  function hideModal() {
    $("monitorModal").classList.remove("show");
    $("monitorTopBtn").focus();
  }

  function closeModal() {
    if (!isOpen()) return;
    hideModal();
    // A pairing code stays valid so it can be entered in WhatsApp on the same phone.
    if (qrPending()) act("/cancel");
  }

  function chooseMethod(next) {
    if (next === method || pending) return;
    method = next;
    actionError = "";
    if (next === "qr" && (state.status === "disconnected" || state.pairingPhone)) act("/connect");
    else if (next === "phone" && qrPending()) act("/cancel");
    else render();
    if (next === "phone") $("monitorPhone").focus();
  }

  async function copyCode() {
    const code = state.pairingCode;
    if (!code) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(code);
      ok = true;
    } catch {
      // The clipboard API is unavailable on plain-HTTP addresses.
      const area = document.createElement("textarea");
      area.value = code;
      area.setAttribute("readonly", "");
      area.style.cssText = "position:fixed;opacity:0;top:0;left:0";
      $("monitorModal").append(area);
      area.select();
      area.setSelectionRange(0, code.length);
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
      area.remove();
      $("monitorCopy").focus();
    }
    const label = $("monitorCopyLabel");
    label.textContent = ok ? "Copied" : "Press and hold the code to copy";
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => (label.textContent = "Copy code"), 2500);
  }

  function submitPhone(e) {
    e.preventDefault();
    const input = $("monitorPhone");
    const phone = joinPhone($("monitorCountry").value, input.value);
    input.setAttribute("aria-invalid", String(!phone));
    if (!phone) {
      actionError = PHONE_ERROR;
      render();
      input.focus();
      return;
    }
    act("/pair", { phone });
  }

  function trapFocus(e) {
    const items = [...$("monitorModal").querySelectorAll("button, input")].filter((el) => !el.disabled && el.offsetParent);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const inside = $("monitorModal").contains(document.activeElement);
    if (e.shiftKey && (document.activeElement === first || !inside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
      e.preventDefault();
      first.focus();
    }
  }

  document.addEventListener("click", (e) => {
    if (e.target.id === "monitorModal" || e.target.closest?.("#monitorClose")) return closeModal();
    if (e.target.closest?.("#monitorTopBtn")) return openModal();
    if (e.target.closest?.("#monitorCopy")) return copyCode();
    const choice = e.target.closest?.("[data-monitor-method]");
    if (choice) return chooseMethod(choice.dataset.monitorMethod);
    const btn = e.target.closest?.("[data-monitor-action], #monitorRefresh");
    if (!btn) return;
    const action = btn.dataset.monitorAction || "refresh";
    if (action === "connect") act("/connect");
    else if (action === "cancel") {
      if (qrPending()) hideModal();
      act("/cancel");
    }
    else if (action === "refresh") act("/groups/refresh");
    else if (action === "retry") {
      actionError = "";
      state = { status: "loading" };
      render();
      refresh();
    } else if (action === "logout" && window.confirm("Disconnect this WhatsApp number from Message Monitor?")) act("/logout");
  });

  document.addEventListener("submit", (e) => {
    if (e.target.id === "monitorPhoneForm") submitPhone(e);
  });

  document.addEventListener("keydown", (e) => {
    if (!isOpen()) return;
    if (e.key === "Escape") closeModal();
    else if (e.key === "Tab") trapFocus(e);
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });

  window.monitorActivity.onGroups(render);
  window.loadMonitorPage = function (background = false) {
    render();
    return Promise.all([refresh(), window.monitorActivity.load(background === true)]);
  };
})();
