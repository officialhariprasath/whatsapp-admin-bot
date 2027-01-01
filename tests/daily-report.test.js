const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { calculateKlReport, buildDailyReport } = require("../kl-engine");
const bill = require("../public/final-bill");
const { renderDailyBillButtonHtml } = require("../public/validation-modal");

const rows = [{ board: "A", no: "9", price: 12, set: 10 }, { board: "AB", no: "12", price: 12, set: 5 }];
const one = (extra = {}) => {
  const report = calculateKlReport(rows, "0950");
  return { groupCode: "NORTH", date: "2026-12-05", slot: "1PM", hasResult: true, result4d: "0950", report, ...extra };
};
const item = (sessionId, slot, result = "1950", r = rows) => ({ sessionId, slot, report: calculateKlReport(r, result) });

describe("combined daily report totals", () => {
  it("orders draws by time and sums every subtotal", () => {
    const d = buildDailyReport([item(3, "8PM", "0950"), item(1, "1PM"), item(4, "11AM", "1111"), item(2, "3PM", "2222")]);
    assert.deepEqual(d.draws.map((x) => x.slot), ["11AM", "1PM", "3PM", "8PM"]);
    const sum = (k) => Math.round(d.draws.reduce((a, x) => a + x.report.subTotal[k], 0) * 1e6) / 1e6;
    assert.deepEqual(d.grandTotal, { qty: sum("qty"), tRate: sum("tRate"), prize: sum("prize"), balance: sum("balance") });
    assert.deepEqual(d.grandTotal, { qty: 60, tRate: 624, prize: 2000, balance: -1376 });
    assert.equal(d.draws[1].result4d, "1950");
  });
  it("avoids floating point drift", () => {
    const sub = { qty: 0.1, tRate: 0.2, prize: 0, balance: 0.2 };
    const d = buildDailyReport([1, 2, 3].map((i) => ({ sessionId: i, slot: `${i}PM`, report: { hasResult: true, rows: [], subTotal: sub } })));
    assert.deepEqual(d.grandTotal, { qty: 0.3, tRate: 0.6, prize: 0, balance: 0.6 });
  });
  it("keeps draws without a result, repeated slots and custom slot names", () => {
    const d = buildDailyReport([item(5, "NIGHT"), item(2, "1PM", ""), item(1, "1PM"), item(9, "1:30PM")]);
    assert.deepEqual(d.draws.map((x) => [x.slot, x.sessionId]), [["1PM", 1], ["1PM", 2], ["1:30PM", 9], ["NIGHT", 5]]);
    assert.equal(d.draws[1].hasResult, false);
    assert.equal(d.grandTotal.qty, 45);
    assert.deepEqual(buildDailyReport([]), { draws: [], grandTotal: { qty: 0, tRate: 0, prize: 0, balance: 0 } });
  });
});

describe("Daily Report presentation", () => {
  it("formats dates as DD-MM-YY", () => {
    assert.equal(bill.formatBillDate("2026-12-05"), "05-12-26");
    assert.equal(bill.formatBillDate("2027-01-31T00:00:00.000Z"), "31-01-27");
    assert.equal(bill.formatBillDate(""), "");
    assert.equal(bill.formatBillDate(null), "");
    assert.equal(bill.formatBillDate("soon"), "soon");
  });
  it("titles the bill Daily Report and hides rows without entries", () => {
    const html = bill.renderKlBillCardHtml(one());
    assert.match(html, /Daily Report/);
    assert.doesNotMatch(html, /KL Report|2026-12-05|3D_30|4D_Box100/);
    assert.match(html, /05-12-26/);
    assert.match(html, />1D</);
    assert.match(html, />2D</);
    assert.match(html, /0950/);
  });
  it("explains an empty bill", () => {
    assert.match(bill.renderKlBillCardHtml(one({ report: calculateKlReport([], "1950") })), /No entries/);
    const wait = bill.renderKlBillCardHtml(one({ hasResult: false, result4d: null, report: calculateKlReport(rows, "") }));
    assert.match(wait, /Awaiting Draw Result/);
    assert.doesNotMatch(wait, /No entries|>1D</);
  });
  it("names files after the report and date", () => {
    assert.equal(bill.billPngName(one()), "Daily_Report_NORTH_05-12-26_1PM.png");
    assert.equal(bill.billPngName({ groupCode: "N O", date: "2026-12-05", draws: [] }), "Daily_Report_N_O_05-12-26_Full_Day.png");
  });
  it("renders each draw with its subtotal and one grand total", () => {
    const d = { groupCode: "<b>X</b>", date: "2026-12-05", ...buildDailyReport([item(1, "1PM"), item(2, "3PM", "1111"), item(3, "6PM", "")]), pending: ["8PM"] };
    const html = bill.renderKlBillCardHtml(d);
    assert.equal(html.match(/class="kl-bill-subtotal"/g).length, 2);
    assert.equal(html.match(/class="kl-bill-grand"/g).length, 1);
    assert.ok(html.indexOf("1PM Draw") < html.indexOf("3PM Draw") && html.indexOf("3PM Draw") < html.indexOf("Grand Total"));
    assert.match(html, /Awaiting Draw Result/);
    assert.match(html, /8PM/);
    assert.match(html, /-688/);
    assert.doesNotMatch(html, /<b>X|3D_30/);
  });
  it("tells repeated draws apart", () => {
    const html = bill.renderKlBillCardHtml({ groupCode: "G", date: "2026-12-05", ...buildDailyReport([item(1, "1PM"), item(2, "1PM")]), pending: [] });
    assert.match(html, /1PM Draw \(1 of 2\)/);
    assert.match(html, /1PM Draw \(2 of 2\)/);
  });
});

describe("full day button", () => {
  const done = { id: 1, has_model_excel: true, is_validated: true, total_si: 2, approved_si: 2 };
  const open = { id: 2, has_model_excel: true, total_si: 2, approved_si: 1 };
  it("appears once any session is validated and the role may see bills", () => {
    const html = renderDailyBillButtonHtml("G1", "2026-12-05", [done, open, null]);
    assert.match(html, /data-bill-action="daily-bill"/);
    assert.match(html, /data-group="G1"/);
    assert.match(html, /data-date="2026-12-05"/);
    assert.match(html, /1 of 2/);
    assert.equal(renderDailyBillButtonHtml("G1", "2026-12-05", [open, null]), "");
    assert.match(renderDailyBillButtonHtml("G1", "2026-12-05", [open], { counts: { ready: 2, total: 3 } }), /2 of 3/);
    assert.equal(renderDailyBillButtonHtml("G1", "2026-12-05", [done], { role: "agent", perms: { final_bill: false } }), "");
    assert.match(renderDailyBillButtonHtml('"><x>', "2026-12-05", [done], { role: "agent" }), /&quot;&gt;&lt;x&gt;/);
  });
});
