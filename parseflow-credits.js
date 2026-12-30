/**
 * ParseFlow credit rules for AI processing: alert limits and once-per-session charging.
 * Any future AI worker should call meter.charge() before it starts processing a session.
 */

const DEFAULT_ALERT_LIMITS = [10000];
const MAX_ALERT_LIMITS = 5;
const MAX_ALERT_LIMIT = 1000000000;
const MAX_CHARGE = 1000000; // ParseFlow's per-request ceiling

const fmt = (n) => Number(n).toLocaleString("en-IN");
const isKeyProblem = (code) => code === "invalid_key" || code === "missing_scope";

function parseAlertLimits(input) {
  if (!Array.isArray(input)) return { error: "Send a list of alert limits." };
  if (input.length > MAX_ALERT_LIMITS) return { error: `You can set up to ${MAX_ALERT_LIMITS} alert limits.` };
  if (!input.every((n) => Number.isInteger(n) && n >= 1 && n <= MAX_ALERT_LIMIT)) {
    return { error: `Each alert limit must be a whole number from 1 to ${fmt(MAX_ALERT_LIMIT)}.` };
  }
  return { limits: [...new Set(input)].sort((a, b) => b - a) };
}

/** The most urgent thing to tell the user, or null. */
function creditAlert({ connected, wallet, error, canSpend, limits = DEFAULT_ALERT_LIMITS }) {
  if (!connected) return { level: "disconnected" };
  if (!wallet) return { level: isKeyProblem(error?.code) ? "blocked" : "unavailable" };
  if (canSpend === false) return { level: "blocked" };
  if (wallet.availableCredits <= 0) return { level: "empty" };
  const crossed = limits.filter((l) => wallet.availableCredits <= l);
  return crossed.length ? { level: "low", limit: Math.min(...crossed) } : null;
}

function createCreditMeter({ store, client, creditsPerMessage = 1, isEnforced = () => true, onSpent = () => {} }) {
  const queues = new Map();

  function blocked(code, isAdmin, credits) {
    if (isKeyProblem(code) || code === "not_connected") {
      return {
        ok: false, status: 402, code: "PARSEFLOW_NOT_CONNECTED",
        error: isAdmin
          ? "AI processing is paused because ParseFlow is not connected. Connect it in Settings → Credits & usage."
          : "AI processing is paused because ParseFlow is not connected. Ask your admin to connect it.",
      };
    }
    if (code === "insufficient_credits") {
      return {
        ok: false, status: 402, code: "PARSEFLOW_INSUFFICIENT_CREDITS",
        error: isAdmin
          ? `Not enough ParseFlow credits. This session needs ${fmt(credits)} credits. Recharge in ParseFlow to continue.`
          : "Not enough ParseFlow credits for AI processing. Ask your admin to recharge.",
      };
    }
    return {
      ok: false, status: 503, code: "PARSEFLOW_UNAVAILABLE",
      error: "Could not confirm your ParseFlow credits. Try again in a minute. You will not be charged twice.",
    };
  }

  async function run({ orgId, sessionId, messages, description, isAdmin = true }) {
    if (!(await isEnforced(orgId))) return { ok: true, creditsCharged: 0 };
    const integration = await store.getParseflowIntegration(orgId);
    if (!integration) return blocked("not_connected", isAdmin);

    const check = await client.getWallet(integration.apiKey);
    if (!check.ok) return blocked(check.code, isAdmin);
    if (check.canSpend === false) return blocked("missing_scope", isAdmin);

    let charge = await store.getCreditCharge(sessionId);
    if (charge && charge.status !== "pending") return { ok: true, creditsCharged: 0 };

    if (!charge) {
      if (messages === 0) return { ok: true, creditsCharged: 0 }; // Nothing processed; a later real upload is billed.
      const credits = messages * creditsPerMessage;
      if (!Number.isInteger(credits) || credits < 1 || credits > MAX_CHARGE) {
        return { ok: false, status: 400, code: "PARSEFLOW_INVALID_CHARGE", error: "This session has an unsupported number of messages." };
      }
      // Saved before calling ParseFlow so a retry reuses the same key and amount.
      charge = await store.reserveCreditCharge({ orgId, sessionId, messages, credits });
      if (charge.status !== "pending") return { ok: true, creditsCharged: 0 };
    }

    const result = await client.chargeUsage(integration.apiKey, {
      credits: charge.credits,
      idempotencyKey: charge.idempotencyKey,
      reference: `session-${sessionId}`,
      description,
    });
    onSpent(orgId);
    // A definite refusal charged nothing, so the next attempt is priced afresh.
    if (result.code === "insufficient_credits") await store.releaseCreditCharge(sessionId);
    if (!result.ok) return blocked(result.code, isAdmin, charge.credits);
    await store.completeCreditCharge(sessionId, result.id);
    return { ok: true, creditsCharged: result.creditsCharged };
  }

  function charge(args) {
    const key = args.sessionId;
    const next = (queues.get(key) || Promise.resolve()).catch(() => {}).then(() => run(args));
    queues.set(key, next);
    const done = () => { if (queues.get(key) === next) queues.delete(key); };
    next.then(done, done);
    return next;
  }

  return { charge };
}

module.exports = { DEFAULT_ALERT_LIMITS, parseAlertLimits, creditAlert, createCreditMeter };
