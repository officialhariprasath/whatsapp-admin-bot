const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ui = require("../public/rates-ui");
const rc = require("../rate-config");
const { TICKET_KEYS } = require("../kl-engine");
const { priceOutOfRange } = require("../public/validation-modal");
const { renderKlBillCardHtml } = require("../public/final-bill");

const D = rc.fullConfig({});
const groupState = (overrides = { rates: {}, prizes: {} }) => ({
  groupCode: "G1", defaults: D, overrides, effective: rc.applyOverrides(D, overrides),
});

describe("rates editor", () => {
  it("renders every rate, prize and range field", () => {
    const html = ui.renderRatesEditorHtml(ui.createRatesDraft(groupState()));
    for (const k of TICKET_KEYS) assert.ok(html.includes(`data-field="rates.${k}"`), k);
    let n = TICKET_KEYS.length;
    for (const [b, props] of Object.entries(D.prizes)) for (const f of Object.keys(props)) {
      assert.ok(html.includes(`data-field="prizes.${b}.${f}"`), `${b}.${f}`);
      n++;
    }
    assert.equal(html.match(/data-field="/g).length, n);
  });

  it("sends only changed fields", () => {
    const d = ui.createRatesDraft(groupState());
    assert.equal(ui.buildRatesPatch(d).changes, 0);
    ui.setRatesField(d, "rates.1D", "11");
    ui.setRatesField(d, "prizes.3D_10.fullWin", "6000");
    const r = ui.buildRatesPatch(d);
    assert.equal(r.changes, 2);
    assert.deepEqual(r.patch, { rates: { "1D": 11 }, prizes: { "3D_10": { fullWin: 6000 } } });
    assert.ok(!rc.applyPatch({ rates: {}, prizes: {} }, r.patch, { allowClear: true }).error);
  });

  it("typing the default value on an inherited field is not a change", () => {
    const d = ui.createRatesDraft(groupState());
    ui.setRatesField(d, "rates.1D", "10.40");
    assert.equal(ui.buildRatesPatch(d).changes, 0);
  });

  it("resetting an overridden field sends null; resetting a fresh edit sends nothing", () => {
    const d = ui.createRatesDraft(groupState({ rates: { "1D": 11 }, prizes: {} }));
    assert.equal(ui.isRatesFieldCustom(d, "rates.1D"), true);
    ui.resetRatesField(d, "rates.1D");
    ui.setRatesField(d, "rates.2D", "9");
    ui.resetRatesField(d, "rates.2D");
    assert.equal(ui.isRatesFieldCustom(d, "rates.1D"), false);
    assert.deepEqual(ui.buildRatesPatch(d).patch, { rates: { "1D": null }, prizes: {} });
  });

  it("blank, negative and huge inputs are errors", () => {
    for (const v of ["", " ", "-1", "abc", "1e9", "2000000"]) {
      const d = ui.createRatesDraft(groupState());
      ui.setRatesField(d, "rates.1D", v);
      assert.ok(ui.buildRatesPatch(d).errors.length, v);
    }
  });

  it("catches inverted and overlapping ranges like the server", () => {
    const cases = [["prizes.1D.minPrice", "14"], ["prizes.3D_10.maxPrice", "20"], ["prizes.4D_60.minPrice", "30"], ["prizes.3D_60.minPrice", "45"]];
    for (const [f, v] of cases) {
      const d = ui.createRatesDraft(groupState());
      ui.setRatesField(d, f, v);
      const [, b, k] = f.split(".");
      const server = rc.validateRanges(rc.applyOverrides(D, { prizes: { [b]: { [k]: Number(v) } } }));
      assert.equal(ui.buildRatesPatch(d).errors.length > 0, Boolean(server), f);
    }
  });

  it("legacy invalid data does not block unrelated edits", () => {
    const legacy = rc.applyOverrides(D, { rates: { "2D": 5000000 }, prizes: { "3D_10": { maxPrice: 22 } } });
    const d = ui.createRatesDraft({ effective: legacy });
    ui.setRatesField(d, "rates.1D", "11");
    assert.deepEqual(ui.buildRatesPatch(d).errors, []);
    ui.setRatesField(d, "prizes.3D_10.maxPrice", "21");
    assert.ok(ui.buildRatesPatch(d).errors.length);
  });

  it("default mode has no reset buttons and sends changes", () => {
    const d = ui.createRatesDraft({ effective: D });
    assert.doesNotMatch(ui.renderRatesEditorHtml(d), /data-reset-field/);
    ui.setRatesField(d, "prizes.2D.win", "1100");
    assert.deepEqual(ui.buildRatesPatch(d).patch, { rates: {}, prizes: { "2D": { win: 1100 } } });
  });

  it("escapes group codes in the customised list", () => {
    const html = ui.renderCustomGroupsHtml([{ group_code: "<img>", overrideCount: 2 }]);
    assert.ok(!html.includes("<img>"));
    assert.match(html, /2 custom/);
    assert.match(ui.renderCustomGroupsHtml([]), /Every group/);
  });
});

describe("out-of-range warnings", () => {
  it("validation helper matches the server", () => {
    const nums = { A: "1", "1DALL": "1", AB: "11", "2DALL": "11", ABC: "111", "3DBox": "111", DABC: "1111", "4DBox": "1111" };
    for (const [board, no] of Object.entries(nums)) for (let price = 1; price <= 125; price++) {
      const row = { board, no, price, set: 1 };
      assert.equal(priceOutOfRange(row, D.prizes), rc.findOutOfRangeRows([row], D).length === 1, `${board} ${price}`);
    }
    assert.equal(priceOutOfRange({ board: "A", no: "1", price: 99, set: 1 }, null), false);
    assert.equal(priceOutOfRange({ board: "Na", no: "Na", price: 99, set: 1 }, D.prizes), false);
  });

  it("final bill shows skipped rows and frozen-rate notes only when relevant", () => {
    const base = { groupCode: "G", report: { rows: [], subTotal: {} } };
    assert.doesNotMatch(renderKlBillCardHtml(base), /outside|older rates/i);
    const html = renderKlBillCardHtml({ ...base, skippedRows: 3, ratesOutdated: true });
    assert.match(html, /3 rows/);
    assert.match(html, /older rates/i);
  });
});

describe("portal wiring", () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, "..", "public", f), "utf8");
  it("all portals load rates-ui.js and gate the button on the permission", () => {
    for (const [h, j] of [["index.html", "app.js"], ["manager.html", "manager.js"], ["agent.html", "agent.js"]]) {
      const html = read(h);
      const a = html.indexOf('src="/rates-ui.js"');
      assert.ok(a > 0 && a < html.indexOf(`src="/${j}"`), h);
      assert.match(read(j), /showGroupView|mountGroupRates/);
    }
    assert.match(read("manager.js"), /managerPerms\.edit_group_rates/);
    assert.match(read("agent.js"), /agentPerms\.edit_group_rates/);
    const agent = read("agent.js");
    const groupsFn = agent.slice(agent.indexOf("async function loadGroups"), agent.indexOf("function openAgentGroupPage"));
    assert.match(groupsFn, /closest\("\[data-agt-open\]"\)/, "handler is bound on the groups table");
    assert.match(read("sw.js"), /"\/rates-ui\.js"/);
  });
});
