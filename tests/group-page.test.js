const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ui = require("../public/rates-ui");
const rc = require("../rate-config");
const { TICKET_KEYS, calculateKlReport } = require("../kl-engine");

const D = rc.fullConfig({});
const read = (f) => fs.readFileSync(path.join(__dirname, "..", "public", f), "utf8").replace(/\r\n/g, "\n");
const fn = (src, name) => src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}\\n`))[0];
const groupState = (o = { rates: {}, prizes: {} }) => ({ groupCode: "G1", defaults: D, overrides: o, effective: rc.applyOverrides(D, o) });
const rowsOf = (html) => [...html.matchAll(/<tr data-band="([^"]+)"[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => ({
  band: m[1], html: m[2], cells: [...m[2].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]),
}));
const text = (h) => h.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

describe("rates table: view mode", () => {
  const html = ui.renderRatesTableHtml(ui.createRatesDraft({ effective: D }));
  it("has the requested columns and one row per ticket", () => {
    const heads = [...html.matchAll(/<th scope="col"[^>]*>([^<]+)<\/th>/g)].map((m) => m[1]);
    assert.deepEqual(heads, ["Ticket", "Accepted price", "Rate", "Box rate", "Full win", "Last 3", "Last 2", "Last 1"]);
    assert.deepEqual(rowsOf(html).map((r) => r.band), Object.keys(D.prizes));
  });
  it("is read-only", () => assert.doesNotMatch(html, /<input|data-reset-field/));
  it("shows each value in the right column", () => {
    const r = Object.fromEntries(rowsOf(html).map((x) => [x.band, x.cells.map(text)]));
    assert.deepEqual(r["1D"], ["10.4–13", "10.4", "–", "100", "–", "–", "–"]);
    assert.deepEqual(r["3D_10"], ["8.5–12", "8.5", "8.5", "5,000", "–", "100", "0"]);
    assert.deepEqual(r["4D_100"], ["85–120", "86", "86", "500,000", "10,000", "1,000", "100"]);
  });
  it("marks only custom values and keeps decimals", () => {
    const h = ui.renderRatesTableHtml(ui.createRatesDraft(groupState({ rates: { "3D_Box25": 21.125 }, prizes: { "1D": { maxPrice: 14 } } })));
    assert.equal(h.match(/is-custom/g).length, 2);
    assert.match(h, /21\.125/);
    assert.match(h, /Default: 20/);
  });
});

describe("rates table: edit mode", () => {
  const rows = Object.fromEntries(rowsOf(ui.renderRatesEditorHtml(ui.createRatesDraft(groupState()))).map((r) => [r.band, r]));
  const fields = (c) => [...c.matchAll(/data-field="([^"]+)"/g)].map((m) => m[1]);
  it("puts both ends of the range in the Accepted price cell", () => {
    for (const [b, r] of Object.entries(rows)) assert.deepEqual(fields(r.cells[0]), [`prizes.${b}.minPrice`, `prizes.${b}.maxPrice`]);
  });
  it("binds every input to the field under its column", () => {
    for (const [b, r] of Object.entries(rows)) {
      const p = D.prizes[b];
      const f = (k) => (k in p ? [`prizes.${b}.${k}`] : []);
      assert.deepEqual(r.cells.slice(1).map(fields), [
        [`rates.${b}`], b.includes("_") ? [`rates.${b.replace("_", "_Box")}`] : [],
        [...f("win"), ...f("fullWin")], f("abcWin"), f("bcWin"), f("cWin"),
      ]);
    }
  });
  it("every field round-trips through the server unchanged", () => {
    const d = ui.createRatesDraft(groupState());
    for (const [f, x] of Object.entries(d.fields)) ui.setRatesField(d, f, String(f.endsWith("maxPrice") ? x.saved - 0.5 : x.saved + 0.25));
    const r = ui.buildRatesPatch(d);
    assert.deepEqual(r.errors, []);
    assert.equal(r.changes, 60);
    const applied = rc.applyPatch({}, r.patch, { allowClear: true });
    assert.equal(rc.countOverrides(applied.config), 60);
    assert.equal(rc.validateRanges(rc.applyOverrides(D, applied.config)), null);
    for (const k of TICKET_KEYS) assert.equal(applied.config.rates[k], D.rates[k] + 0.25);
  });
  it("opening and leaving edit mode changes nothing", () => {
    const d = ui.createRatesDraft(groupState({ rates: { "1D": 11 }, prizes: { "4D_60": { abcWin: 0 } } }));
    ui.renderRatesEditorHtml(d);
    assert.equal(ui.buildRatesPatch(d).changes, 0);
  });
  it("rejects odd range input", () => {
    for (const v of ["10-12", "10–12", "₹10", "1,5", "--1", ".", "1.2.3", "1000000.5", "Infinity"]) {
      const d = ui.createRatesDraft(groupState());
      ui.setRatesField(d, "prizes.1D.minPrice", v);
      assert.ok(ui.buildRatesPatch(d).errors.length, v);
    }
  });
  it("an edited range and prize reach the engine as entered", () => {
    const d = ui.createRatesDraft(groupState());
    ui.setRatesField(d, "prizes.3D_60.minPrice", "45");
    ui.setRatesField(d, "rates.3D_Box60", "40");
    ui.setRatesField(d, "prizes.3D_60.fullWin", "1000");
    const cfg = rc.applyOverrides(D, rc.applyPatch({}, ui.buildRatesPatch(d).patch, { allowClear: true }).config);
    const rep = calculateKlReport([{ board: "3DBox", no: "111", price: 46, set: 2 }], "1111", cfg);
    assert.equal(rep.subTotal.tRate, 80);
    assert.equal(rep.subTotal.prize, 2000);
  });
});

describe("group page routing", () => {
  it("parses the new and legacy addresses", () => {
    assert.deepEqual(ui.parseGroupPath("/group/abc-1"), { code: "ABC-1", view: "slots" });
    assert.deepEqual(ui.parseGroupPath("/group/ABC/"), { code: "ABC", view: "slots" });
    assert.deepEqual(ui.parseGroupPath("/group/ABC/slots"), { code: "ABC", view: "slots" });
    assert.deepEqual(ui.parseGroupPath("/group/ABC/rates"), { code: "ABC", view: "rates" });
    assert.equal(ui.groupPath("ABC"), "/group/ABC");
    assert.equal(ui.groupPath("ABC", "rates"), "/group/ABC/rates");
  });
  it("ignores anything else", () => {
    for (const p of ["/", "/group", "/group/", "/group/A/B", "/group/A/rates/x", "/x/group/A", "/group/%E0%A4%A", "", null]) {
      assert.equal(ui.parseGroupPath(p), null, String(p));
    }
  });
});

describe("group actions placement", () => {
  const app = read("app.js");
  it("admin list offers only the report", () => {
    for (const name of ["renderGroupsCards", "renderGroupTableRow"]) {
      const acts = [...fn(app, name).matchAll(/data-group-action="(\w+)"/g)].map((m) => m[1]);
      assert.deepEqual(acts, ["report"], name);
    }
  });
  it("admin group page holds edit, delete and rates", () => {
    const page = read("index.html").split('id="page-group-slots"')[1].split('id="mainTabsBundle"')[0];
    for (const id of ["groupPageEdit", "groupPageDelete", "groupPageRates", "groupPageSlots"]) assert.match(page, new RegExp(`id="${id}"`));
    assert.match(page, /data-group-view="rates"/);
  });
  it("manager list offers only the report; edit and rates live inside", () => {
    const m = read("manager.js");
    const list = fn(m, "managerGroupButtons");
    assert.match(list, /data-mgr-report/);
    assert.doesNotMatch(list, /data-mgr-edit|data-mgr-rates|data-mgr-open/);
    assert.match(fn(m, "renderManagerGroupPageActions"), /managerPerms\.edit_group_rates/);
    assert.match(read("manager.html"), /id="groupPageRates"/);
  });
  it("agent list has no rates button", () => {
    const a = read("agent.js");
    const list = a.slice(a.indexOf("async function loadGroups"), a.indexOf("function openAgentGroupPage"));
    assert.doesNotMatch(list, /mountGroupRates|openGroupRatesPage/);
    assert.match(fn(a, "openAgentGroupPage"), /mountGroupRates/);
  });
});

describe("group page layout", () => {
  for (const f of ["index.html", "manager.html"]) {
    it(`${f} keeps back, title and date in the top header`, () => {
      const html = read(f);
      const top = html.split('<header class="topbar">')[1].split("</header>")[0];
      for (const s of ['id="groupSlotPageTitle"', 'id="groupSlotPageDate"', "closeGroupSlotsPage()", 'data-day-step="-1"', 'data-day-step="1"']) assert.ok(top.includes(s), s);
      assert.equal(html.split('id="groupSlotPageDate"').length, 2);
      const page = html.split('id="page-group-slots"')[1].split('id="groupPageRatesBody"')[0];
      assert.doesNotMatch(page, /groupSlotPageTitle|groupSlotPageDate|card-header/);
    });
  }
  it("steps dates across month, year and leap boundaries", () => {
    assert.equal(ui.shiftIsoDate("2026-12-31", 1), "2027-01-01");
    assert.equal(ui.shiftIsoDate("2026-03-01", -1), "2026-02-28");
    assert.equal(ui.shiftIsoDate("2028-03-01", -1), "2028-02-29");
    assert.equal(ui.shiftIsoDate("", 1), "");
    assert.equal(ui.shiftIsoDate("nope", 1), "");
  });
  it("summarises the day's slots", () => {
    assert.equal(ui.groupSlotsSummary([]), "No time slots");
    assert.equal(ui.groupSlotsSummary([{ slot: "1PM", session: null }]), "No sessions yet \u00b7 1 slot");
    assert.equal(ui.groupSlotsSummary([{ session: {} }, { session: null }]), "1 of 2 slots used");
  });
  it("empty cards do not repeat the date", () => {
    const h = ui.idleSlotCardHtml("1PM");
    assert.match(h, /slot-card/);
    assert.match(h, /1PM/);
    assert.doesNotMatch(h, /\d{4}-\d{2}-\d{2}/);
    assert.doesNotMatch(ui.idleSlotCardHtml("<b>"), /<b>/);
  });
});
