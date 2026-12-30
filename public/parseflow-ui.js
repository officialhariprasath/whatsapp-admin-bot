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

  function renderParseflowPlansHtml(plans) {
    if (!plans || plans.ok === false) {
      return `<p class="empty">${esc(plans?.message || "Could not load ParseFlow plans.")}</p>`;
    }
    const list = Array.isArray(plans.plans) ? plans.plans : [];
    if (!list.length) return '<p class="empty">No plans are published on ParseFlow yet.</p>';
    const tax = plans.taxLabel && Number(plans.taxRatePercent) > 0 ? ` + ${esc(plans.taxLabel)}` : "";
    const cards = list
      .map((p) => {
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
          </div>`;
      })
      .join("");
    return `<div class="pf-plan-grid">${cards}</div>`;
  }

  function renderParseflowConnectionHtml(summary) {
    if (!summary || !summary.connected) {
      return `
        <p class="agents-settings-help">Connect your ParseFlow account to see remaining credits here. In ParseFlow, open <strong>Console → API keys</strong>, create a key with the <code>wallet:read</code> scope, and paste it below. The key is stored on the server only and never shown again.</p>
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
        ${w.lowCreditAlert ? `<p class="plan-warning">Credits are at or below the low-balance alert (${esc(fmtNumber(w.lowCreditThreshold))}). Top up soon.</p>` : ""}`
      : `<p class="plan-warning is-over">${esc(summary.walletError?.message || "ParseFlow is unavailable right now.")}</p>`;
    return `
      ${balance}
      <p class="agents-settings-help">Connected key: <code>${esc(summary.keyHint || "")}</code></p>
      <div class="pf-actions">
        <button type="button" class="btn btn-secondary btn-sm" data-pf-action="refresh"><i class="fa-solid fa-rotate"></i> Refresh</button>
        ${buyUrl ? `<a class="btn btn-primary btn-sm" href="${esc(buyUrl)}" target="_blank" rel="noopener noreferrer"><i class="fa-solid fa-cart-shopping"></i> Buy credits</a>` : ""}
        <button type="button" class="btn btn-danger btn-sm" data-pf-action="disconnect"><i class="fa-solid fa-link-slash"></i> Disconnect</button>
      </div>`;
  }

  /* ---------- Browser wiring (admin only) ---------- */

  let lastSummary = null;
  let lastFetchedAt = 0;
  const LOAD_ERROR = "Could not load ParseFlow details. Check your connection and try again.";

  function authHeaders(extra = {}) {
    return typeof getAuthHeaders === "function" ? { ...getAuthHeaders(), ...extra } : extra;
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
    if (plansEl) plansEl.innerHTML = renderParseflowPlansHtml(summary?.plans);
  }

  function paintLoadError() {
    paintCreditsStat({ value: "!", detail: "Could not load ParseFlow details", tone: "error" });
    const body = document.getElementById("parseflowBody");
    const plansEl = document.getElementById("parseflowPlans");
    if (body && !isTypingKey()) body.innerHTML = `<p class="plan-warning is-over">${esc(LOAD_ERROR)}</p>`;
    if (plansEl) plansEl.innerHTML = `<p class="empty">${esc(LOAD_ERROR)}</p>`;
  }

  async function loadParseflowSummary({ refresh = false, maxAgeMs = 0 } = {}) {
    if (typeof document === "undefined") return null;
    if (!refresh && maxAgeMs > 0 && lastSummary && Date.now() - lastFetchedAt < maxAgeMs) {
      paintCreditsStat(creditsStatView(lastSummary));
      return lastSummary;
    }
    let res;
    try {
      res = await fetch(`/api/parseflow/summary${refresh ? "?refresh=1" : ""}`, { headers: authHeaders() });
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
    paintCreditsStat(creditsStatView(lastSummary));
    paintSettings(lastSummary);
    return lastSummary;
  }

  async function sendParseflow(method, body) {
    try {
      const res = await fetch("/api/settings/parseflow", {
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
    if (typeof confirm === "function" && !confirm("Disconnect ParseFlow? Credits will no longer show here.")) return;
    const { ok, data } = await sendParseflow("DELETE");
    if (!ok) return toast(data.error || "Could not disconnect ParseFlow", "error");
    toast("ParseFlow disconnected", "success");
    await loadParseflowSummary();
  }

  function bindParseflowUi() {
    const body = document.getElementById("parseflowBody");
    if (!body || body.dataset.bound) return;
    body.dataset.bound = "1";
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
  };
  if (typeof module !== "undefined" && module.exports) module.exports = exported;
  if (typeof window !== "undefined") Object.assign(window, exported);
})();
