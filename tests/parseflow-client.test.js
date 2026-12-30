const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createParseflowClient, isValidParseflowKey, maskParseflowKey } = require("../parseflow-client");

const KEY = "pf_live_abcdEFGH1234ijklMNOP5678qrst";

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const PRICING = {
  currency: "INR",
  tax_label: "GST",
  tax_rate_percent: 18,
  packages: [
    {
      id: "1",
      code: "starter",
      name: "Starter",
      description: "For small teams",
      currency: "INR",
      price_amount: "499.00",
      gst_rate_percent: "18",
      gst_amount: "89.82",
      total_with_gst: "588.82",
      credits: 1000,
      validity_days: 90,
      is_featured: false,
      is_custom_pricing: false,
      price_per_1k: "499.00",
      savings_percent: null,
      features: ["1,000 credits", "Email support"],
      rate_limit_rpm: 60,
      history_retention_days: 30,
      support_tier: "email",
      custom_integration: false,
    },
    {
      id: "2",
      code: "enterprise",
      name: "Enterprise",
      description: "Custom volume",
      currency: "INR",
      price_amount: null,
      gst_rate_percent: "18",
      gst_amount: null,
      total_with_gst: null,
      credits: null,
      validity_days: null,
      is_featured: true,
      is_custom_pricing: true,
      price_per_1k: null,
      savings_percent: null,
      features: ["<script>x</script>"],
      rate_limit_rpm: 600,
      history_retention_days: 365,
      support_tier: "priority",
      custom_integration: true,
    },
  ],
};

describe("ParseFlow key helpers", () => {
  it("accepts only ParseFlow-shaped keys", () => {
    assert.equal(isValidParseflowKey(KEY), true);
    assert.equal(isValidParseflowKey("pf_test_abcdEFGH1234ijklMNOP"), true);
    for (const bad of ["", null, 42, "sk_live_abcdEFGH1234ijkl", "pf_live_short", "pf_live_abc def ghi jkl mno pq", `pf_live_${"a".repeat(80)}`]) {
      assert.equal(isValidParseflowKey(bad), false, String(bad));
    }
  });

  it("masks keys so the secret is never shown", () => {
    const m = maskParseflowKey(KEY);
    assert.equal(m, "pf_live_abcd…qrst");
    assert.ok(!m.includes("EFGH1234"));
    assert.equal(maskParseflowKey(""), "");
  });
});

describe("ParseFlow client: wallet", () => {
  it("calls the wallet endpoint with the bearer key and maps the balance", async () => {
    const calls = [];
    const client = createParseflowClient({
      baseUrl: "http://pf.local/",
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        return jsonResponse(200, {
          organisation_name: "Acme",
          available_credits: 4321,
          total_purchased_credits: 5000,
          total_consumed_credits: 679,
          low_credit_threshold: 100,
          low_credit_alert_active: false,
          is_demo: false,
        });
      },
    });
    const r = await client.getWallet(KEY);
    assert.equal(calls[0].url, "http://pf.local/api/v1/account/wallet");
    assert.equal(calls[0].opts.headers.Authorization, `Bearer ${KEY}`);
    assert.deepEqual(r, {
      ok: true,
      wallet: {
        organisationName: "Acme",
        availableCredits: 4321,
        totalPurchasedCredits: 5000,
        totalConsumedCredits: 679,
        lowCreditThreshold: 100,
        lowCreditAlert: false,
      },
    });
  });

  it("maps 401 / 403 / network / garbage into safe error codes", async () => {
    const cases = [
      [async () => jsonResponse(401, { detail: "Invalid" }), "invalid_key"],
      [async () => jsonResponse(403, { detail: "missing wallet:read" }), "missing_scope"],
      [async () => jsonResponse(500, {}), "unavailable"],
      [async () => { throw new Error("ECONNREFUSED"); }, "unreachable"],
      [async () => jsonResponse(200, { available_credits: "lots" }), "bad_response"],
    ];
    for (const [fetchImpl, code] of cases) {
      const r = await createParseflowClient({ baseUrl: "http://pf.local", fetchImpl }).getWallet(KEY);
      assert.equal(r.ok, false);
      assert.equal(r.code, code);
      assert.equal(typeof r.message, "string");
      assert.ok(!r.message.includes(KEY), "error messages must never echo the key");
    }
  });

  it("never sends a malformed key to ParseFlow", async () => {
    let called = false;
    const client = createParseflowClient({ baseUrl: "http://pf.local", fetchImpl: async () => { called = true; } });
    const r = await client.getWallet("not-a-key");
    assert.equal(r.code, "invalid_key");
    assert.equal(called, false);
  });

  it("times out slow responses", async () => {
    const client = createParseflowClient({
      baseUrl: "http://pf.local",
      timeoutMs: 30,
      fetchImpl: (url, opts) =>
        new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    });
    const r = await client.getWallet(KEY);
    assert.equal(r.code, "unreachable");
  });
});

describe("ParseFlow client: plans", () => {
  it("maps public pricing packages and caches them", async () => {
    let calls = 0;
    let t = 1000;
    const client = createParseflowClient({
      baseUrl: "http://pf.local",
      pricingTtlMs: 60000,
      now: () => t,
      fetchImpl: async (url) => {
        calls += 1;
        assert.equal(url, "http://pf.local/api/v1/public/pricing");
        return jsonResponse(200, PRICING);
      },
    });
    const r = await client.getPlans();
    assert.equal(r.ok, true);
    assert.equal(r.currency, "INR");
    assert.equal(r.taxLabel, "GST");
    assert.equal(r.plans.length, 2);
    assert.deepEqual(r.plans[0], {
      code: "starter",
      name: "Starter",
      description: "For small teams",
      currency: "INR",
      credits: 1000,
      price: 499,
      totalWithTax: 588.82,
      validityDays: 90,
      pricePer1k: 499,
      savingsPercent: null,
      isFeatured: false,
      isCustomPricing: false,
      features: ["1,000 credits", "Email support"],
    });
    assert.equal(r.plans[1].price, null);
    assert.equal(r.plans[1].isCustomPricing, true);

    await client.getPlans();
    assert.equal(calls, 1, "second call within TTL is served from cache");
    t += 61000;
    await client.getPlans();
    assert.equal(calls, 2, "cache expires after TTL");
  });

  it("does not cache failures", async () => {
    let n = 0;
    const client = createParseflowClient({
      baseUrl: "http://pf.local",
      fetchImpl: async () => (++n === 1 ? jsonResponse(503, {}) : jsonResponse(200, PRICING)),
    });
    assert.equal((await client.getPlans()).ok, false);
    assert.equal((await client.getPlans()).ok, true);
  });
});
