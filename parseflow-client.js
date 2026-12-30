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

const LIVE_API_URL = "https://parseflow-api.vercel.app";
const LIVE_WEB_URL = "https://parseflow-web.vercel.app";

function httpUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

function resolveParseflowConfig(env = process.env) {
  const onRender = Boolean(env.RENDER);
  const usable = (raw) => {
    const u = httpUrl(raw);
    if (!u) return null;
    // A leftover local address can never work on the hosted server.
    if (onRender && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return null;
    return u;
  };
  const clean = (u) => u.href.replace(/\/+$/, "");
  const api = usable(env.PARSEFLOW_API_URL);
  const consoleUrl = usable(env.PARSEFLOW_CONSOLE_URL);
  const web = consoleUrl ? consoleUrl.origin : LIVE_WEB_URL;
  const perMessage = Number(env.PARSEFLOW_CREDITS_PER_MESSAGE || 1);
  return {
    apiUrl: api ? clean(api) : LIVE_API_URL,
    rechargeUrl: consoleUrl && consoleUrl.pathname !== "/" ? clean(consoleUrl) : `${web}/console/credits`,
    checkoutUrl: `${web}/console/checkout`,
    pricingUrl: `${web}/pricing`,
    creditsPerMessage: Number.isInteger(perMessage) && perMessage >= 1 && perMessage <= 1000 ? perMessage : 1,
    // Automated suites that predate credits run unmetered unless they opt in.
    testBypass: env.WHATSAPP_STUB === "1" && !onRender && env.NODE_ENV !== "production",
  };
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

  async function request(path, headers = {}, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${root}${path}`, {
        method: payload ? "POST" : "GET",
        headers: { Accept: "application/json", ...(payload ? { "Content-Type": "application/json" } : {}), ...headers },
        body: payload ? JSON.stringify(payload) : undefined,
        redirect: "error",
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
      ...(typeof body.can_meter_usage === "boolean" ? { canSpend: body.can_meter_usage } : {}),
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

  /** Deducts credits. Repeating a call with the same idempotencyKey never charges twice. */
  async function chargeUsage(apiKey, { credits, idempotencyKey, reference, description }) {
    if (!isValidParseflowKey(apiKey)) return fail("invalid_key", "That is not a valid ParseFlow API key.");
    if (!root) return fail("not_configured", "ParseFlow URL is not configured on this server.");
    let out;
    try {
      out = await request(
        "/api/v1/account/usage",
        { Authorization: `Bearer ${apiKey}`, "Idempotency-Key": idempotencyKey },
        { units: credits, reference, description: String(description || "").slice(0, 150) || undefined }
      );
    } catch {
      return fail("unreachable", "Could not reach ParseFlow. Try again in a minute.");
    }
    const { res, body } = out;
    if (res.status === 401) return fail("invalid_key", "ParseFlow rejected this API key (invalid or revoked).");
    if (res.status === 402) return fail("insufficient_credits", "Not enough ParseFlow credits.");
    if (res.status === 403) return fail("missing_scope", "This ParseFlow API key needs the 'wallet:read' and 'process:text' scopes.");
    if (res.status === 409) return fail("conflict", "ParseFlow could not confirm this charge. Try again.");
    if (!res.ok) return fail("unavailable", `ParseFlow returned an error (${res.status}).`);
    if (typeof body?.id !== "string" || !body.id || body.credits_charged !== credits || !Number.isInteger(body.balance_after)) {
      return fail("bad_response", "ParseFlow sent an unexpected response.");
    }
    return { ok: true, id: body.id, creditsCharged: credits, balanceAfter: body.balance_after, replay: Boolean(body.idempotent_replay) };
  }

  const clearPlansCache = () => { pricingCache = null; };

  return { getWallet, getPlans, chargeUsage, clearPlansCache };
}

module.exports = { createParseflowClient, isValidParseflowKey, maskParseflowKey, resolveParseflowConfig };
