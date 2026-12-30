/**
 * Server-side client for the ParseFlow API (credits wallet + public credit plans).
 * The org's ParseFlow API key never leaves this server.
 */

const KEY_RE = /^pf_(live|test)_[A-Za-z0-9]{16,64}$/;

function isValidParseflowKey(key) {
  return typeof key === "string" && KEY_RE.test(key);
}

function maskParseflowKey(key) {
  if (!isValidParseflowKey(key)) return "";
  const head = key.slice(0, key.indexOf("_", 3) + 1);
  return `${head}${key.slice(head.length, head.length + 4)}…${key.slice(-4)}`;
}

function toNumberOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fail(code, message) {
  return { ok: false, code, message };
}

function createParseflowClient({
  baseUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
  pricingTtlMs = 5 * 60 * 1000,
  now = Date.now,
} = {}) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  let pricingCache = null;

  async function request(path, headers = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${root}${path}`, {
        method: "GET",
        headers: { Accept: "application/json", ...headers },
        signal: controller.signal,
      });
      let body = null;
      try {
        body = await res.json();
      } catch {}
      return { res, body };
    } finally {
      clearTimeout(timer);
    }
  }

  async function getWallet(apiKey) {
    if (!isValidParseflowKey(apiKey)) return fail("invalid_key", "That is not a valid ParseFlow API key.");
    if (!root) return fail("not_configured", "ParseFlow URL is not configured on this server.");
    let out;
    try {
      out = await request("/api/v1/account/wallet", { Authorization: `Bearer ${apiKey}` });
    } catch {
      return fail("unreachable", "Could not reach ParseFlow. Try again in a minute.");
    }
    const { res, body } = out;
    if (res.status === 401) return fail("invalid_key", "ParseFlow rejected this API key (invalid or revoked).");
    if (res.status === 403) return fail("missing_scope", "This ParseFlow API key needs the 'wallet:read' scope.");
    if (!res.ok) return fail("unavailable", `ParseFlow returned an error (${res.status}).`);
    const available = body?.available_credits;
    if (!Number.isInteger(available)) return fail("bad_response", "ParseFlow sent an unexpected response.");
    return {
      ok: true,
      wallet: {
        organisationName: String(body.organisation_name || ""),
        availableCredits: available,
        totalPurchasedCredits: Number(body.total_purchased_credits) || 0,
        totalConsumedCredits: Number(body.total_consumed_credits) || 0,
        lowCreditThreshold: Number(body.low_credit_threshold) || 0,
        lowCreditAlert: Boolean(body.low_credit_alert_active),
      },
    };
  }

  async function getPlans() {
    if (!root) return fail("not_configured", "ParseFlow URL is not configured on this server.");
    if (pricingCache && now() - pricingCache.at < pricingTtlMs) return pricingCache.value;
    let out;
    try {
      out = await request("/api/v1/public/pricing");
    } catch {
      return fail("unreachable", "Could not reach ParseFlow plans.");
    }
    const { res, body } = out;
    if (!res.ok) return fail("unavailable", `ParseFlow returned an error (${res.status}).`);
    if (!Array.isArray(body?.packages)) return fail("bad_response", "ParseFlow sent an unexpected response.");
    const value = {
      ok: true,
      currency: String(body.currency || "INR"),
      taxLabel: String(body.tax_label || ""),
      taxRatePercent: toNumberOrNull(body.tax_rate_percent),
      plans: body.packages.map((p) => ({
        code: String(p.code || ""),
        name: String(p.name || ""),
        description: String(p.description || ""),
        currency: String(p.currency || body.currency || "INR"),
        credits: toNumberOrNull(p.credits),
        price: toNumberOrNull(p.price_amount),
        totalWithTax: toNumberOrNull(p.total_with_gst),
        validityDays: toNumberOrNull(p.validity_days),
        pricePer1k: toNumberOrNull(p.price_per_1k),
        savingsPercent: toNumberOrNull(p.savings_percent),
        isFeatured: Boolean(p.is_featured),
        isCustomPricing: Boolean(p.is_custom_pricing),
        features: Array.isArray(p.features) ? p.features.map(String) : [],
      })),
    };
    pricingCache = { at: now(), value };
    return value;
  }

  return { getWallet, getPlans };
}

module.exports = { createParseflowClient, isValidParseflowKey, maskParseflowKey };
