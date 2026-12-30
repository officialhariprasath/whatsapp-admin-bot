const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { DEFAULT_RATE_CONFIG, calculateKlReport } = require("../kl-engine");
const rc = require("../rate-config");

const D = () => rc.fullConfig(DEFAULT_RATE_CONFIG);
const empty = () => ({ rates: {}, prizes: {} });

describe("rate config: merging and diffing", () => {
  it("fullConfig fills gaps from built-in defaults and never mutates them", () => {
    const c = rc.fullConfig({ rates: { "1D": 5 }, prizes: { "1D": { win: 90 } } });
    assert.equal(c.rates["1D"], 5);
    assert.equal(c.rates["2D"], 10.4);
    assert.deepEqual(c.prizes["1D"], { minPrice: 10.4, maxPrice: 13, win: 90 });
    assert.equal(DEFAULT_RATE_CONFIG.rates["1D"], 10.4);
    for (const junk of [null, undefined, "x", [], { rates: null, prizes: 3 }]) assert.deepEqual(rc.fullConfig(junk), D());
  });

  it("ignores unknown keys in stored data", () => {
    const c = rc.fullConfig(JSON.parse('{"rates":{"9D":1,"__proto__":{"x":1}},"prizes":{"1D":{"bogus":2}}}'));
    assert.deepEqual(c, D());
  });

  it("untouched fields follow the default", () => {
    const ovr = { rates: { "1D": 11 }, prizes: { "3D_10": { fullWin: 6000 } } };
    const base = D();
    base.rates["2D"] = 12;
    base.prizes["3D_10"].bcWin = 150;
    const eff = rc.applyOverrides(base, ovr);
    assert.equal(eff.rates["1D"], 11);
    assert.equal(eff.rates["2D"], 12);
    assert.equal(eff.prizes["3D_10"].fullWin, 6000);
    assert.equal(eff.prizes["3D_10"].bcWin, 150);
    assert.equal(base.rates["1D"], 10.4, "base untouched");
  });

  it("diffConfig keeps only differences and counts them", () => {
    const c = D();
    c.rates["4D_Box100"] = 80;
    c.prizes["2D"].win = 900;
    const diff = rc.diffConfig(D(), c);
    assert.deepEqual(diff, { rates: { "4D_Box100": 80 }, prizes: { "2D": { win: 900 } } });
    assert.equal(rc.countOverrides(diff), 2);
    assert.equal(rc.countOverrides(empty()), 0);
    assert.ok(rc.sameConfig(D(), rc.fullConfig({})));
    assert.ok(!rc.sameConfig(D(), c));
  });
});

describe("rate config: patch validation", () => {
  const bad = [ "", " ", "abc", "12abc", "0x10", "1e5", "Infinity", -1, -0.01, NaN, Infinity, true, false, [], [5], {}, "1,000", 1e12, "9".repeat(400)];

  it("accepts numbers, decimal strings and zero", () => {
    const r = rc.applyPatch(D(), { rates: { "1D": "11.25", "2D": 0, "3D_10": " 9 " }, prizes: { "1D": { win: "120" } } });
    assert.equal(r.error, undefined);
    assert.equal(r.config.rates["1D"], 11.25);
    assert.equal(r.config.rates["2D"], 0);
    assert.equal(r.config.rates["3D_10"], 9);
    assert.equal(r.config.prizes["1D"].win, 120);
  });

  it("rejects every non-numeric or out-of-bounds value", () => {
    for (const v of [...bad, null]) {
      assert.ok(rc.applyPatch(D(), { rates: { "1D": v } }).error, `rate ${String(v)}`);
      assert.ok(rc.applyPatch(D(), { prizes: { "1D": { win: v } } }).error, `prize ${String(v)}`);
    }
    for (const v of bad) assert.ok(rc.applyPatch(empty(), { rates: { "1D": v } }, { allowClear: true }).error);
  });

  it("enforces upper limits", () => {
    assert.ok(!rc.applyPatch(D(), { rates: { "1D": 1000000 } }).error);
    assert.ok(rc.applyPatch(D(), { rates: { "1D": 1000000.01 } }).error);
    assert.ok(rc.applyPatch(D(), { prizes: { "4D_100": { maxPrice: 1000001 } } }).error);
    assert.ok(!rc.applyPatch(D(), { prizes: { "4D_100": { fullWin: 1000000000 } } }).error);
    assert.ok(rc.applyPatch(D(), { prizes: { "4D_100": { fullWin: 1000000001 } } }).error);
  });

  it("rejects malformed shapes and unknown or prototype keys", () => {
    const cases = [
      { rates: [] }, { rates: null }, { rates: "x" }, { prizes: [] }, { prizes: null },
      { rates: { "5D": 1 } }, { rates: { constructor: 1 } },
      { prizes: { "3D_Box10": { fullWin: 1 } } }, { prizes: { toString: {} } },
      { prizes: { "1D": 5 } }, { prizes: { "1D": null } }, { prizes: { "1D": { fullWin: 5 } } },
      { prizes: { "1D": { hasOwnProperty: 5 } } },
      JSON.parse('{"rates":{"__proto__":5}}'), JSON.parse('{"prizes":{"__proto__":{"win":5}}}'),
      JSON.parse('{"prizes":{"1D":{"__proto__":5}}}'),
    ];
    for (const c of cases) assert.ok(rc.applyPatch(D(), c).error, JSON.stringify(c));
    assert.equal({}.win, undefined);
  });

  it("null clears a group override and drops empty bands", () => {
    const r = rc.applyPatch({ rates: { "1D": 11, "2D": 12 }, prizes: { "1D": { win: 5 } } },
      { rates: { "1D": null }, prizes: { "1D": { win: null } } }, { allowClear: true });
    assert.deepEqual(r.config, { rates: { "2D": 12 }, prizes: {} });
  });

  it("an empty patch changes nothing", () => {
    assert.deepEqual(rc.applyPatch(D(), {}).config, D());
  });
});

describe("rate config: price ranges", () => {
  const withBand = (k, p) => { const c = D(); Object.assign(c.prizes[k], p); return c; };

  it("defaults are valid", () => assert.equal(rc.validateRanges(D()), null));
  it("min above max is rejected; min equal to max is fine", () => {
    assert.match(rc.validateRanges(withBand("1D", { minPrice: 14 })), /1D/);
    assert.equal(rc.validateRanges(withBand("1D", { minPrice: 13 })), null);
  });
  it("overlapping 3D or 4D ranges are rejected, including a shared edge and reordered ranges", () => {
    assert.match(rc.validateRanges(withBand("3D_10", { maxPrice: 20 })), /3D_10.*3D_25|3D_25.*3D_10/);
    assert.match(rc.validateRanges(withBand("4D_100", { minPrice: 1, maxPrice: 200 })), /4D_/);
    assert.match(rc.validateRanges(withBand("3D_60", { minPrice: 9, maxPrice: 10 })), /3D_/);
    assert.equal(rc.validateRanges(withBand("3D_10", { maxPrice: 19.99 })), null);
    assert.equal(rc.validateRanges(withBand("3D_60", { minPrice: 1, maxPrice: 5 })), null);
  });
  it("ranges of different families may overlap", () => {
    assert.equal(rc.validateRanges(withBand("2D", { minPrice: 1, maxPrice: 500 })), null);
  });
});

describe("rate config: out-of-range prices", () => {
  it("finds only valid rows whose price fits no range", () => {
    const rows = [
      { board: "A", no: "1", price: 12, set: 1 },
      { board: "ABC", no: "123", price: 50, set: 2 },
      { board: "4DBox", no: "1234", price: 35, set: 1 },
      { board: "Na", no: "Na", price: 0, set: 0 },
      { board: "A", no: "1", price: 0, set: 1 },
      null,
    ];
    const out = rc.findOutOfRangeRows(rows, D());
    assert.deepEqual(out.map((r) => r.index), [1, 2]);
    assert.deepEqual(rc.findOutOfRangeRows(null, D()), []);
  });

  it("agrees with the engine for every board across many prices", () => {
    const nums = { A: "1", B: "1", C: "1", "1DALL": "1", AB: "11", BC: "11", AC: "11", "2DALL": "11", ABC: "111", "3DBox": "111", DABC: "1111", "4DBox": "1111" };
    for (const [board, no] of Object.entries(nums)) {
      for (let price = 0.5; price <= 130; price += 0.5) {
        const row = { board, no, price, set: 1 };
        const counted = calculateKlReport([row], "1111", D()).subTotal.qty > 0;
        assert.equal(rc.findOutOfRangeRows([row], D()).length === 0, counted, `${board} @ ${price}`);
      }
    }
  });

  it("custom ranges and prizes drive the engine", () => {
    const c = rc.applyOverrides(D(), { rates: { "3D_60": 40 }, prizes: { "3D_60": { minPrice: 45, fullWin: 25000 } } });
    const rep = calculateKlReport([{ board: "ABC", no: "234", price: 50, set: 2 }], "1234", c);
    assert.deepEqual(rep.subTotal, { qty: 2, tRate: 80, prize: 50000, balance: -49920 });
  });
});
