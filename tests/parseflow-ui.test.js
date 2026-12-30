const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  creditsStatView,
  renderParseflowPlansHtml,
  renderParseflowConnectionHtml,
} = require("../public/parseflow-ui");

const WALLET = {
  organisationName: "PF Acme",
  availableCredits: 4321,
  totalPurchasedCredits: 5000,
  totalConsumedCredits: 679,
  lowCreditThreshold: 100,
  lowCreditAlert: false,
};

describe("ParseFlow credits stat card", () => {
  it("not connected prompts the admin to connect", () => {
    assert.deepEqual(creditsStatView({ connected: false }), {
      value: "—",
      detail: "Connect ParseFlow in Settings",
      tone: "muted",
    });
    assert.equal(creditsStatView(null).tone, "muted");
  });

  it("connected shows remaining credits with Indian grouping", () => {
    const v = creditsStatView({ connected: true, wallet: WALLET });
    assert.equal(v.value, "4,321");
    assert.equal(v.detail, "ParseFlow credits remaining");
    assert.equal(v.tone, "ok");
    const big = creditsStatView({ connected: true, wallet: { ...WALLET, availableCredits: 1234567 } });
    assert.equal(big.value, "12,34,567");
  });

  it("low balance is flagged", () => {
    const v = creditsStatView({ connected: true, wallet: { ...WALLET, availableCredits: 40, lowCreditAlert: true } });
    assert.equal(v.tone, "low");
    assert.match(v.detail, /low/i);
  });

  it("an error from ParseFlow is shown instead of a stale number", () => {
    const v = creditsStatView({ connected: true, wallet: null, walletError: { code: "invalid_key", message: "rejected" } });
    assert.equal(v.value, "!");
    assert.equal(v.tone, "error");
    assert.match(v.detail, /rejected/);
  });
});

describe("ParseFlow plans", () => {
  const plans = {
    ok: true,
    currency: "INR",
    taxLabel: "GST",
    taxRatePercent: 18,
    plans: [
      { code: "starter", name: "Starter", description: "Small teams", currency: "INR", credits: 1000, price: 499, totalWithTax: 588.82, validityDays: 90, pricePer1k: 499, savingsPercent: null, isFeatured: false, isCustomPricing: false, features: ["1,000 credits"] },
      { code: "growth", name: "Growth <b>", description: "Busy", currency: "INR", credits: 5000, price: 1999, totalWithTax: 2358.82, validityDays: 180, pricePer1k: 399.8, savingsPercent: 20, isFeatured: true, isCustomPricing: false, features: ["<img src=x onerror=alert(1)>"] },
      { code: "enterprise", name: "Enterprise", description: "", currency: "INR", credits: null, price: null, totalWithTax: null, validityDays: null, pricePer1k: null, savingsPercent: null, isFeatured: false, isCustomPricing: true, features: [] },
    ],
  };

  it("renders every plan with price, credits, validity and tax note", () => {
    const html = renderParseflowPlansHtml(plans);
    assert.match(html, /Starter/);
    assert.match(html, /₹499/);
    assert.match(html, /1,000 credits/);
    assert.match(html, /90 days/);
    assert.match(html, /\+ GST/);
    assert.match(html, /Save 20%/);
    assert.match(html, /Custom pricing/);
    assert.match(html, /pf-plan--featured/);
  });

  it("does not add a tax note when ParseFlow prices include tax (rate 0)", () => {
    const html = renderParseflowPlansHtml({
      ok: true,
      currency: "USD",
      taxLabel: "Taxes",
      taxRatePercent: 0,
      plans: [{ code: "plan-starter", name: "Starter", currency: "USD", credits: 100000, price: 130, totalWithTax: 130, validityDays: 365, pricePer1k: 1.3, isFeatured: false, isCustomPricing: false, features: [] }],
    });
    assert.match(html, /\$130/);
    assert.ok(!/\+ Taxes/.test(html), html);
    assert.match(html, /\$1\.30 per 1,000/);
  });

  it("escapes text coming from ParseFlow", () => {
    const html = renderParseflowPlansHtml(plans);
    assert.ok(!html.includes("<img"));
    assert.ok(!html.includes("Growth <b>"));
    assert.match(html, /&lt;img/);
  });

  it("shows a friendly message when plans cannot be loaded or are empty", () => {
    assert.match(renderParseflowPlansHtml({ ok: false, message: "Could not reach ParseFlow plans." }), /Could not reach ParseFlow plans/);
    assert.match(renderParseflowPlansHtml({ ok: true, plans: [] }), /No plans/);
    assert.match(renderParseflowPlansHtml(null), /No plans|Could not/);
  });
});

describe("ParseFlow connection panel", () => {
  it("not connected shows a password-type key field and Connect button", () => {
    const html = renderParseflowConnectionHtml({ connected: false });
    assert.match(html, /type="password"/);
    assert.match(html, /id="parseflowKeyInput"/);
    assert.match(html, /data-pf-action="connect"/);
    assert.match(html, /wallet:read/);
  });

  it("connected shows the masked key, balance, refresh, disconnect and buy link", () => {
    const html = renderParseflowConnectionHtml({
      connected: true,
      keyHint: "pf_live_okok…okok",
      wallet: WALLET,
      consoleUrl: "https://parseflow.example/console/credits",
    });
    assert.match(html, /pf_live_okok…okok/);
    assert.match(html, /PF Acme/);
    assert.match(html, /4,321/);
    assert.match(html, /data-pf-action="refresh"/);
    assert.match(html, /data-pf-action="disconnect"/);
    assert.match(html, /href="https:\/\/parseflow\.example\/console\/credits"/);
    assert.match(html, /rel="noopener noreferrer"/);
    assert.ok(!html.includes('type="password"'));
  });

  it("does not render a buy link for non-http URLs", () => {
    const html = renderParseflowConnectionHtml({ connected: true, keyHint: "k", wallet: WALLET, consoleUrl: "javascript:alert(1)" });
    assert.ok(!html.includes("javascript:"));
  });

  it("connected but failing shows the error and still allows reconnecting", () => {
    const html = renderParseflowConnectionHtml({
      connected: true,
      keyHint: "pf_live_okok…okok",
      wallet: null,
      walletError: { code: "invalid_key", message: "ParseFlow rejected this API key <x>" },
    });
    assert.match(html, /ParseFlow rejected this API key &lt;x&gt;/);
    assert.match(html, /data-pf-action="disconnect"/);
  });
});

describe("ParseFlow browser wiring", () => {
  const MODULE = require.resolve("../public/parseflow-ui");
  const SUMMARY = {
    connected: true,
    keyHint: "pf_live_okok…okok",
    wallet: WALLET,
    walletError: null,
    plans: { ok: true, currency: "INR", taxLabel: "GST", taxRatePercent: 18, plans: [] },
    consoleUrl: null,
  };

  function fakePage({ withKeyInput = "" } = {}) {
    const el = (extra = {}) => ({ innerHTML: "", textContent: "", value: "", dataset: {}, ...extra });
    const nodes = {
      statCreditsCard: el(),
      statCredits: el(),
      statCreditsDetail: el(),
      parseflowBody: el({ innerHTML: "<p>Loading…</p>" }),
      parseflowPlans: el({ innerHTML: "<p>Loading…</p>" }),
    };
    if (withKeyInput) nodes.parseflowKeyInput = el({ value: withKeyInput });
    return { nodes, document: { activeElement: null, getElementById: (id) => nodes[id] || null } };
  }

  function load({ page, fetchImpl }) {
    delete require.cache[MODULE];
    global.document = page.document;
    global.fetch = fetchImpl;
    return require(MODULE);
  }

  const okFetch = (body, calls) => async (url) => {
    calls.push(url);
    return { ok: true, status: 200, json: async () => body };
  };

  const realFetch = global.fetch;
  const cleanup = () => {
    delete global.document;
    global.fetch = realFetch;
    delete require.cache[MODULE];
  };

  it("paints the dashboard card and settings from the summary", async () => {
    const page = fakePage();
    const calls = [];
    try {
      const ui = load({ page, fetchImpl: okFetch(SUMMARY, calls) });
      await ui.loadParseflowSummary();
      assert.equal(page.nodes.statCredits.textContent, "4,321");
      assert.equal(page.nodes.statCreditsCard.dataset.tone, "ok");
      assert.match(page.nodes.parseflowBody.innerHTML, /4,321/);
    } finally {
      cleanup();
    }
  });

  it("does not wipe an API key the admin is typing", async () => {
    const page = fakePage({ withKeyInput: "pf_live_half-typed" });
    page.nodes.parseflowBody.innerHTML = '<form data-pf-form="connect"><input id="parseflowKeyInput"></form>';
    try {
      const ui = load({ page, fetchImpl: okFetch({ ...SUMMARY, connected: false, wallet: null }, []) });
      await ui.loadParseflowSummary();
      assert.equal(page.nodes.parseflowBody.innerHTML, '<form data-pf-form="connect"><input id="parseflowKeyInput"></form>');
      assert.equal(page.nodes.statCreditsCard.dataset.tone, "muted");
    } finally {
      cleanup();
    }
  });

  it("shows an error instead of 'Loading…' when the summary cannot be fetched", async () => {
    for (const fetchImpl of [
      async () => { throw new TypeError("Failed to fetch"); },
      async () => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) }),
    ]) {
      const page = fakePage();
      try {
        const ui = load({ page, fetchImpl });
        assert.equal(await ui.loadParseflowSummary(), null);
        assert.doesNotMatch(page.nodes.parseflowBody.innerHTML, /Loading/);
        assert.match(page.nodes.parseflowBody.innerHTML, /Could not load ParseFlow/);
        assert.doesNotMatch(page.nodes.parseflowPlans.innerHTML, /Loading/);
        assert.equal(page.nodes.statCreditsCard.dataset.tone, "error");
      } finally {
        cleanup();
      }
    }
  });

  it("live dashboard refreshes reuse a recent summary instead of calling ParseFlow again", async () => {
    const page = fakePage();
    const calls = [];
    try {
      const ui = load({ page, fetchImpl: okFetch(SUMMARY, calls) });
      await ui.loadParseflowSummary({ maxAgeMs: 30000 });
      await ui.loadParseflowSummary({ maxAgeMs: 30000 });
      await ui.loadParseflowSummary({ maxAgeMs: 30000 });
      assert.equal(calls.length, 1);
      await ui.loadParseflowSummary({ refresh: true });
      assert.equal(calls.length, 2);
      assert.match(calls[1], /refresh=1/);
    } finally {
      cleanup();
    }
  });
});
