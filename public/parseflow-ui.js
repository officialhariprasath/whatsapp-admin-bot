/* ParseFlow credits & plans: rendering helpers + admin dashboard / settings wiring. */
(function () {
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtNumber(n) {
    return Number(n || 0).toLocaleString("en-IN");
  }

  function fmtMoney(amount, currency) {
    if (amount == null) return "";
    const decimals = Number.isInteger(Number(amount)) ? 0 : 2;
    try {
      return new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: currency || "INR",
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }).format(amount);
    } catch {
      return `${currency || ""} ${amount}`.trim();
    }
  }

  function safeHttpUrl(url) {
    return typeof url === "string" && /^https?:\/\//i.test(url) ? url : null;
  }

  function creditsStatView(summary) {
    if (!summary || !summary.connected) {
      return { value: "—", detail: "Connect ParseFlow in Settings", tone: "muted" };
    }
    if (!summary.wallet) {
      return { value: "!", detail: summary.walletError?.message || "ParseFlow is unavailable", tone: "error" };
    }
    const w = summary.wallet;
    return {
      value: fmtNumber(w.availableCredits),
      detail: w.lowCreditAlert ? "ParseFlow credits low — top up soon" : "ParseFlow credits remaining",
      tone: w.lowCreditAlert ? "low" : "ok",
    };
  }

  function externalLink(url, label, cls = "btn btn-primary btn-sm", icon = "fa-bolt") {
    return `<a class="${cls}" href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-credit-external><i class="fa-solid ${icon}" aria-hidden="true"></i> ${esc(label)}</a>`;
  }

  function renderParseflowPlansHtml(plans, links) {
    if (!plans || plans.ok === false) {
      return `<p class="empty">${esc(plans?.message || "Could not load ParseFlow plans.")}</p>`;
    }
    const list = Array.isArray(plans.plans) ? plans.plans : [];
    if (!list.length) return '<p class="empty">No plans are published on ParseFlow yet.</p>';
    const tax = plans.taxLabel && Number(plans.taxRatePercent) > 0 ? ` + ${esc(plans.taxLabel)}` : "";
    const checkout = safeHttpUrl(links?.checkoutUrl);
    const pricing = safeHttpUrl(links?.pricingUrl);
    const cards = list
      .map((p) => {
        const custom = p.isCustomPricing || p.price == null;
        const buy = custom
          ? pricing && externalLink(pricing, "Contact ParseFlow", "btn btn-secondary btn-sm", "fa-arrow-up-right-from-square")
          : checkout && p.code && externalLink(`${checkout}?package=${encodeURIComponent(p.code)}`, "Buy on ParseFlow", p.isFeatured ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm", "fa-cart-shopping");
        const price = p.isCustomPricing || p.price == null
          ? '<span class="pf-plan-price">Custom pricing</span>'
          : `<span class="pf-plan-price">${esc(fmtMoney(p.price, p.currency))}</span><span class="pf-plan-tax">${tax}</span>`;
        const meta = [
          p.credits != null ? `${fmtNumber(p.credits)} credits` : null,
          p.validityDays != null ? `Valid ${fmtNumber(p.validityDays)} days` : null,
          p.pricePer1k != null && !p.isCustomPricing ? `${esc(fmtMoney(p.pricePer1k, p.currency))} per 1,000` : null,
        ].filter(Boolean);
        const features = (p.features || []).map((f) => `<li>${esc(f)}</li>`).join("");
        return `
          <div class="pf-plan${p.isFeatured ? " pf-plan--featured" : ""}">
            <div class="pf-plan-head">
              <h4>${esc(p.name)}</h4>
              ${p.isFeatured ? '<span class="pf-plan-badge">Popular</span>' : ""}
              ${p.savingsPercent ? `<span class="pf-plan-badge pf-plan-badge--save">Save ${esc(p.savingsPercent)}%</span>` : ""}
            </div>
            <div class="pf-plan-price-row">${price}</div>
            ${meta.length ? `<p class="pf-plan-meta">${meta.join(" · ")}</p>` : ""}
            ${p.description ? `<p class="pf-plan-desc">${esc(p.description)}</p>` : ""}
            ${features ? `<ul class="pf-plan-features">${features}</ul>` : ""}
            ${buy || ""}
          </div>`;
      })
      .join("");
    return `<div class="pf-plan-grid">${cards}</div>`;
  }

  const STILL_WORKS = "Messages are still received and Excel files are still saved.";

  function costText(summary) {
    const n = Number(summary?.creditsPerMessage);
    return n > 0 ? `AI processing uses ${fmtNumber(n)} ${n === 1 ? "credit" : "credits"} per message.` : "";
  }

  /** What to tell the user about their credits, or null when all is well. */
  function creditAlertView(summary) {
    const level = summary?.alert?.level;
    if (!level) return null;
    const staff = Boolean(summary.staff);
    const url = safeHttpUrl(summary.consoleUrl);
    const settings = (label) => ({ settings: true, label });
    const recharge = staff ? null : url ? { href: url, label: "Recharge now" } : settings("Open settings");
    const connect = staff ? null : settings("Connect ParseFlow");
    const fix = staff ? "Ask your admin to connect it." : "Connect ParseFlow to continue.";
    const balance = fmtNumber(summary.wallet?.availableCredits);
    switch (level) {
      case "disconnected":
        return { tone: "danger", title: "ParseFlow is not connected", message: `AI processing is paused. ${STILL_WORKS} ${fix}`, action: connect };
      case "blocked":
        return { tone: "danger", title: "ParseFlow connection needs attention", message: `AI processing is paused. ${STILL_WORKS} ${staff ? "Ask your admin to reconnect it." : `${summary.walletError?.message || ""} Disconnect and connect a new key in Settings.`.trim()}`, action: staff ? null : settings("Fix connection") };
      case "unavailable":
        return { tone: "warning", title: "Can't reach ParseFlow", message: `AI processing is paused until ParseFlow is reachable. ${STILL_WORKS}`, action: staff ? null : { retry: true, label: "Try again" } };
      case "empty":
        return { tone: "danger", title: "Out of ParseFlow credits", message: `AI processing is paused. ${STILL_WORKS} ${staff ? "Ask your admin to recharge." : "Recharge to continue."}`, action: recharge };
      case "low":
        return { tone: "warning", title: "ParseFlow credits are running low", message: `You have ${balance} credits left, at or below your alert limit of ${fmtNumber(summary.alert.limit)}. Recharge to keep AI processing running.`, action: recharge };
      default:
        return null;
    }
  }

  function alertActionHtml(action, cls = "btn btn-primary") {
    if (!action) return "";
    if (action.href) return externalLink(action.href, action.label, cls);
    const attr = action.retry ? "data-credit-retry" : "data-credit-settings";
    return `<button type="button" class="${cls}" ${attr}>${esc(action.label)}</button>`;
  }

  function renderCreditLimitsHtml(summary) {
    const limits = Array.isArray(summary?.alertLimits) ? summary.alertLimits : [];
    const chips = limits
      .map((l) => `<li class="pf-limit" data-value="${esc(l)}"><span>${esc(fmtNumber(l))}</span><button type="button" data-pf-limit-remove="${esc(l)}" aria-label="Remove alert at ${esc(fmtNumber(l))} credits"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></li>`)
      .join("");
    return `
      <p class="agents-settings-help">When your balance is at or below a limit, you'll see an alert each time you log in. You can set up to 5 limits.</p>
      ${chips ? `<ul class="pf-limits">${chips}</ul>` : '<p class="pf-limits-empty">Low-credit alerts are off. You\'ll still be told when credits run out.</p>'}
      <form class="pf-connect-form form-group" data-pf-form="limit" novalidate>
        <input type="text" inputmode="numeric" id="creditLimitInput" placeholder="e.g. 10000" aria-label="New alert limit in credits" aria-describedby="creditLimitError" autocomplete="off" maxlength="13" />
        <button type="submit" class="btn btn-primary" data-pf-limit-add><i class="fa-solid fa-plus" aria-hidden="true"></i> Add limit</button>
      </form>
      <p class="plan-warning is-over" id="creditLimitError" role="alert"></p>`;
  }

  function renderParseflowConnectionHtml(summary) {
    const cost = costText(summary);
    if (!summary || !summary.connected) {
      return `
        <p class="plan-warning is-over">AI processing is paused until ParseFlow is connected. ${STILL_WORKS}</p>
        <p class="agents-settings-help">Recharge and spend your AI credits through ParseFlow. ${esc(cost)} In ParseFlow, open <strong>Console → API keys</strong>, create a key with the <code>wallet:read</code> and <code>process:text</code> scopes, and paste it below. The key is stored on the server only and never shown again.</p>
        <form class="pf-connect-form form-group" data-pf-form="connect" autocomplete="off">
          <input type="password" id="parseflowKeyInput" placeholder="pf_live_…" aria-label="ParseFlow API key" autocomplete="off" spellcheck="false" />
          <button type="submit" class="btn btn-primary" data-pf-action="connect"><i class="fa-solid fa-link"></i> Connect</button>
        </form>`;
    }
    const w = summary.wallet;
    const buyUrl = safeHttpUrl(summary.consoleUrl);
    const balance = w
      ? `
        <div class="pf-balance${w.lowCreditAlert ? " pf-balance--low" : ""}">
          <span class="pf-balance-value">${esc(fmtNumber(w.availableCredits))}</span>
          <span class="pf-balance-label">credits remaining</span>
        </div>
        <p class="agents-settings-help">ParseFlow account: <strong>${esc(w.organisationName)}</strong> · Purchased ${esc(fmtNumber(w.totalPurchasedCredits))} · Used ${esc(fmtNumber(w.totalConsumedCredits))}</p>
        ${cost ? `<p class="agents-settings-help">${esc(cost)} Each session is charged once.</p>` : ""}
        ${summary.walletError ? `<p class="plan-warning is-over">${esc(summary.walletError.message)}</p>` : ""}
        ${w.availableCredits <= 0
          ? '<p class="plan-warning is-over">You are out of credits. Recharge to continue AI processing.</p>'
          : w.lowCreditAlert ? `<p class="plan-warning">Credits are at or below the low-balance alert (${esc(fmtNumber(w.lowCreditThreshold))}). Top up soon.</p>` : ""}`
      : `<p class="plan-warning is-over">${esc(summary.walletError?.message || "ParseFlow is unavailable right now.")}</p>`;
    return `
      ${balance}
      <p class="agents-settings-help">Connected key: <code>${esc(summary.keyHint || "")}</code></p>
      <div class="pf-actions">
        <button type="button" class="btn btn-secondary btn-sm" data-pf-action="refresh"><i class="fa-solid fa-rotate"></i> Refresh</button>
        ${buyUrl ? externalLink(buyUrl, "Recharge") : ""}
        <button type="button" class="btn btn-danger btn-sm" data-pf-action="disconnect"><i class="fa-solid fa-link-slash"></i> Disconnect</button>
      </div>`;
  }

  /* ---------- Browser wiring (admin only) ---------- */

  let lastSummary = null;
  let lastFetchedAt = 0;
  const LOAD_ERROR = "Could not load ParseFlow details. Check your connection and try again.";

  let isStaff = false;
  let alertsStarted = false;
  let leftToRecharge = false;
  let focusBeforeModal = null;
  const SEEN_KEY = "creditAlertSeen";

  function authToken() {
    try { return localStorage.getItem("authToken") || ""; } catch { return ""; }
  }

  function authHeaders(extra = {}) {
    return typeof getAuthHeaders === "function" ? { ...getAuthHeaders(), ...extra } : { "x-auth-token": authToken(), ...extra };
  }

  /* ---------- Alerts ---------- */

  function closeCreditAlert() {
    const m = document.getElementById("creditAlertModal");
    if (!m || !m.classList.contains("show")) return;
    m.classList.remove("show");
    if (focusBeforeModal?.isConnected) focusBeforeModal.focus();
    focusBeforeModal = null;
  }

  function onAlertClick(e) {
    const t = e.target.closest("[data-credit-close],[data-credit-settings],[data-credit-retry],[data-credit-external]");
    if (!t) return;
    if (t.hasAttribute("data-credit-external")) leftToRecharge = true;
    closeCreditAlert();
    if (t.hasAttribute("data-credit-settings") && typeof openParseflowSettings === "function") openParseflowSettings();
    if (t.hasAttribute("data-credit-retry")) loadParseflowSummary({ refresh: true }).catch(() => {});
  }

  function showCreditAlert(view) {
    let m = document.getElementById("creditAlertModal");
    if (!m) {
      m = document.createElement("div");
      m.id = "creditAlertModal";
      m.className = "modal-overlay";
      m.setAttribute("role", "alertdialog");
      m.setAttribute("aria-modal", "true");
      m.setAttribute("aria-labelledby", "creditAlertTitle");
      m.setAttribute("aria-describedby", "creditAlertMessage");
      m.addEventListener("click", (e) => (e.target === m ? closeCreditAlert() : onAlertClick(e)));
      m.addEventListener("keydown", (e) => {
        e.stopPropagation(); // Keep shortcuts of any dialog underneath from firing.
        if (e.key === "Escape") return closeCreditAlert();
        if (e.key !== "Tab") return;
        const items = [...m.querySelectorAll("a,button")];
        const edge = e.shiftKey ? items[0] : items[items.length - 1];
        if (document.activeElement === edge) {
          e.preventDefault();
          (e.shiftKey ? items[items.length - 1] : items[0]).focus();
        }
      });
      document.body.appendChild(m);
    }
    m.dataset.tone = view.tone;
    m.innerHTML = `
      <div class="modal-card modal-sm credit-modal">
        <div class="credit-modal-icon" aria-hidden="true"><i class="fa-solid fa-triangle-exclamation"></i></div>
        <h3 id="creditAlertTitle">${esc(view.title)}</h3>
        <p id="creditAlertMessage">${esc(view.message)}</p>
        <div class="credit-modal-actions">
          ${alertActionHtml(view.action)}
          <button type="button" class="btn btn-secondary" data-credit-close>${view.action ? "Later" : "OK"}</button>
        </div>
      </div>`;
    if (!m.classList.contains("show")) focusBeforeModal = document.activeElement;
    m.classList.add("show");
    m.querySelector("a,button").focus();
  }

  /** Pops up once per login, and again only if a different limit or problem is reached. */
  function shouldPopUp(alert) {
    const login = authToken().slice(-12);
    const id = `${login}:${alert ? `${alert.level}:${alert.limit || ""}` : "ok"}`;
    try {
      if (localStorage.getItem(SEEN_KEY) === id) return false;
      localStorage.setItem(SEEN_KEY, id);
    } catch {
      if (shouldPopUp.last === id) return false;
      shouldPopUp.last = id;
    }
    return Boolean(alert);
  }

  function paintCreditAlert(summary, { quiet = false } = {}) {
    const banner = document.getElementById("creditBanner");
    if (!banner || !alertsStarted) return;
    const view = creditAlertView(summary);
    banner.hidden = !view;
    const html = view
      ? `<i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i><p><strong>${esc(view.title)}.</strong> ${esc(view.message)}</p>${alertActionHtml(view.action, "btn btn-primary btn-sm")}`
      : "";
    if (banner.dataset.html !== html) {
      banner.innerHTML = html;
      banner.dataset.html = html;
    }
    if (view) banner.dataset.tone = view.tone;
    if (shouldPopUp(view ? summary.alert : null) && !quiet) showCreditAlert(view);
    else if (!view && banner.dataset.wasShown === "1") closeCreditAlert();
    banner.dataset.wasShown = view ? "1" : "0";
  }

  /** Called by the upload flow when the server refuses AI output. */
  function showCreditBlock(code, message) {
    const level = { PARSEFLOW_NOT_CONNECTED: "disconnected", PARSEFLOW_INSUFFICIENT_CREDITS: "empty", PARSEFLOW_UNAVAILABLE: "unavailable" }[code];
    if (!level || !alertsStarted) return false;
    const view = creditAlertView({ ...lastSummary, staff: isStaff, alert: { level } });
    if (level === "empty") view.title = "Not enough ParseFlow credits";
    showCreditAlert({ ...view, message: `${message} ${STILL_WORKS}` });
    loadParseflowSummary({ quiet: true }).catch(() => {});
    return true;
  }

  function startCreditAlerts({ staff = false } = {}) {
    const banner = document.getElementById("creditBanner");
    if (!banner || alertsStarted) return;
    alertsStarted = true;
    isStaff = staff;
    banner.addEventListener("click", onAlertClick);
    document.addEventListener("click", (e) => {
      if (e.target.closest?.("[data-credit-external]")) leftToRecharge = true;
    });
    window.addEventListener("focus", () => {
      if (!leftToRecharge) return;
      leftToRecharge = false;
      loadParseflowSummary({ refresh: true }).catch(() => {});
    });
    loadParseflowSummary().catch(() => {});
  }

  let trailingRefresh = null;
  function refreshCreditAlerts() {
    if (!alertsStarted || trailingRefresh) return;
    const wait = Math.max(0, lastFetchedAt + 30000 - Date.now());
    trailingRefresh = setTimeout(() => {
      trailingRefresh = null;
      loadParseflowSummary().catch(() => {});
    }, wait);
  }

  function toast(msg, type) {
    if (typeof showToast === "function") showToast(msg, type);
  }

  function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function paintCreditsStat(view) {
    const card = document.getElementById("statCreditsCard");
    if (!card) return;
    setText("statCredits", view.value);
    setText("statCreditsDetail", view.detail);
    card.dataset.tone = view.tone;
  }

  function isTypingKey() {
    const input = document.getElementById("parseflowKeyInput");
    return Boolean(input && (input.value || document.activeElement === input));
  }

  function paintSettings(summary) {
    const body = document.getElementById("parseflowBody");
    const plansEl = document.getElementById("parseflowPlans");
    if (body && !(summary && !summary.connected && isTypingKey())) {
      body.innerHTML = renderParseflowConnectionHtml(summary);
    }
    if (plansEl) plansEl.innerHTML = renderParseflowPlansHtml(summary?.plans, summary);
    const pricing = safeHttpUrl(summary?.pricingUrl);
    const link = document.getElementById("parseflowPricingLink");
    if (link && pricing) link.href = pricing;
    paintLimits(summary);
  }

  function paintLimits(summary, force = false) {
    const el = document.getElementById("creditLimitsBody");
    if (!el) return;
    const state = JSON.stringify(summary?.alertLimits || []);
    if (!force && el.dataset.state === state) return;
    el.dataset.state = state;
    el.innerHTML = renderCreditLimitsHtml(summary);
  }

  function paintLoadError() {
    paintCreditsStat({ value: "!", detail: "Could not load ParseFlow details", tone: "error" });
    const body = document.getElementById("parseflowBody");
    const plansEl = document.getElementById("parseflowPlans");
    if (body && !isTypingKey()) body.innerHTML = `<p class="plan-warning is-over">${esc(LOAD_ERROR)}</p>`;
    if (plansEl) plansEl.innerHTML = `<p class="empty">${esc(LOAD_ERROR)}</p>`;
    const limitsEl = document.getElementById("creditLimitsBody");
    if (limitsEl) limitsEl.innerHTML = `<p class="empty">${esc(LOAD_ERROR)}</p>`;
  }

  async function loadParseflowSummary({ refresh = false, maxAgeMs = 0, quiet = false } = {}) {
    if (typeof document === "undefined") return null;
    if (!refresh && maxAgeMs > 0 && lastSummary && Date.now() - lastFetchedAt < maxAgeMs) {
      paintCreditsStat(creditsStatView(lastSummary));
      return lastSummary;
    }
    let res;
    try {
      const url = isStaff ? "/api/parseflow/status" : `/api/parseflow/summary${refresh ? "?refresh=1" : ""}`;
      res = await fetch(url, { headers: authHeaders() });
    } catch {
      res = null;
    }
    if (!res || !res.ok) {
      if (res?.status === 401 && typeof logout === "function") {
        logout();
        return null;
      }
      if (lastSummary) {
        paintCreditsStat(creditsStatView(lastSummary));
        if (refresh) toast("Could not refresh ParseFlow credits", "error");
      } else {
        paintLoadError();
      }
      return null;
    }
    lastSummary = await res.json();
    lastFetchedAt = Date.now();
    if (isStaff) lastSummary = { ...lastSummary, staff: true };
    else {
      paintCreditsStat(creditsStatView(lastSummary));
      paintSettings(lastSummary);
    }
    paintCreditAlert(lastSummary, { quiet });
    return lastSummary;
  }

  async function sendParseflow(method, body, path = "/api/settings/parseflow") {
    try {
      const res = await fetch(path, {
        method,
        headers: authHeaders(body ? { "Content-Type": "application/json" } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
      return { ok: res.ok, data: await res.json().catch(() => ({})) };
    } catch {
      return { ok: false, data: { error: "Could not reach BillMaster. Check your connection." } };
    }
  }

  async function connectParseflow(apiKey) {
    const { ok, data } = await sendParseflow("PUT", { apiKey });
    if (!ok) {
      toast(data.error || "Could not connect ParseFlow", "error");
      return false;
    }
    toast("ParseFlow connected", "success");
    const input = document.getElementById("parseflowKeyInput");
    if (input) input.value = "";
    await loadParseflowSummary();
    return true;
  }

  async function disconnectParseflow() {
    if (typeof confirm === "function" && !confirm("Disconnect ParseFlow? AI processing will stop until you connect again.")) return;
    const { ok, data } = await sendParseflow("DELETE");
    if (!ok) return toast(data.error || "Could not disconnect ParseFlow", "error");
    toast("ParseFlow disconnected", "success");
    await loadParseflowSummary({ quiet: true });
  }

  function bindLimits() {
    const el = document.getElementById("creditLimitsBody");
    if (!el) return;
    let saving = false;
    const current = () => lastSummary?.alertLimits || [];
    const fail = (msg) => setText("creditLimitError", msg);
    async function save(limits, done) {
      if (saving) return;
      saving = true;
      el.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try {
        const { ok, data } = await sendParseflow("PUT", { limits }, "/api/settings/parseflow/alerts");
        if (!ok) return fail(data.error || "Could not save the alert limits");
        lastSummary = { ...lastSummary, alertLimits: data.alertLimits };
        paintLimits(lastSummary, true);
        document.getElementById("creditLimitInput")?.focus();
        toast(done, "success");
        await loadParseflowSummary({ quiet: true });
      } finally {
        saving = false;
        el.querySelectorAll("button").forEach((b) => (b.disabled = false));
      }
    }
    el.addEventListener("submit", (e) => {
      e.preventDefault();
      const raw = (document.getElementById("creditLimitInput")?.value || "").replace(/[,\s]/g, "");
      const n = /^\d+$/.test(raw) ? Number(raw) : 0;
      if (n < 1 || n > 1000000000) return fail("Enter a whole number of credits, such as 10000.");
      if (current().includes(n)) return fail("That limit is already set.");
      if (current().length >= 5) return fail("You can set up to 5 limits. Remove one first.");
      save([...current(), n], "Alert limit added");
    });
    el.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pf-limit-remove]");
      if (btn) save(current().filter((l) => l !== Number(btn.dataset.pfLimitRemove)), "Alert limit removed");
    });
  }

  function bindParseflowUi() {
    const body = document.getElementById("parseflowBody");
    if (!body || body.dataset.bound) return;
    body.dataset.bound = "1";
    bindLimits();
    body.addEventListener("submit", async (e) => {
      if (!e.target.matches('[data-pf-form="connect"]')) return;
      e.preventDefault();
      const input = document.getElementById("parseflowKeyInput");
      const btn = e.target.querySelector("button");
      const key = (input?.value || "").trim();
      if (!key) return toast("Paste your ParseFlow API key", "error");
      if (btn) btn.disabled = true;
      try {
        await connectParseflow(key);
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    body.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-pf-action]");
      if (!btn || btn.dataset.pfAction === "connect") return;
      btn.disabled = true;
      try {
        if (btn.dataset.pfAction === "refresh") await loadParseflowSummary({ refresh: true });
        else if (btn.dataset.pfAction === "disconnect") await disconnectParseflow();
      } finally {
        btn.disabled = false;
      }
    });
  }

  const exported = {
    creditsStatView,
    renderParseflowPlansHtml,
    renderParseflowConnectionHtml,
    loadParseflowSummary,
    bindParseflowUi,
    creditAlertView,
    renderCreditLimitsHtml,
    startCreditAlerts,
    refreshCreditAlerts,
    showCreditBlock,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = exported;
  if (typeof window !== "undefined") Object.assign(window, exported);
})();
