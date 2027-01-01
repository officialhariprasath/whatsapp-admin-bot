// Combined daily bill: API totals, access rules, and the flow in each portal.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const XLSX = require("xlsx");
const db = require("../db");
const { hashPassword } = require("../auth");
const { formatBillNumber, formatBillDate } = require("../public/final-bill");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const BROWSER = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = JSON.stringify;

async function call(url, token, method = "GET", body) {
  const res = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", "x-auth-token": token || "" }, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
async function api(...a) {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[0]}: ${r.status} ${q(r.data)}`);
  return r.data;
}

describe("combined daily bill", () => {
  const stamp = Date.now(), sfx = String(stamp).slice(-5);
  const G = `DAY_${sfx}`, G2 = `DAYB_${sfx}`, G3 = `DAYC_${sfx}`;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const orgs = [], sids = {};
  let adm, other, mgr, agt, proc, dir, ws, seq = 0;
  const pending = new Map(), errors = [];
  const url = (g = G, d = date) => `/api/groups/${g}/daily-bill?date=${d}`;

  async function session(key, g, slot, rows, { d = date, approve = 1, count = 1 } = {}) {
    const sid = (sids[key] = await db.createSession(g, slot, `9176${sfx}${Object.keys(sids).length}`, d));
    await db.endSession(sid, null);
    if (!rows) return sid;
    const wb = XLSX.readFile(path.join(__dirname, "..", "template_excel", "lottery_output.xlsm"), { bookVBA: true });
    wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet([["SI.NO", "Input", "Confidence", "board", "no", "price", "set"],
      ...Array.from({ length: count }, (_, i) => [i + 1, "A 9", 0.9, "A", "9", 12, 10])]);
    const fd = new FormData();
    fd.append("file", new Blob([XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true })]), "b.xlsm");
    assert.equal((await fetch(`${BASE}/api/sessions/${sid}/model-excel?force=1`, { method: "POST", headers: { "x-auth-token": adm }, body: fd })).status, 200);
    for (let i = 1; i <= approve; i++) await api(`/api/sessions/${sid}/validation/${i}`, adm, "PUT", { rows });
    return sid;
  }
  const bets = (k) => [
    { board: "A", no: "9", price: 12, set: 40 * k }, { board: "AB", no: "95", price: 12, set: 2 * k }, { board: "BC", no: "11", price: 12, set: 300 * k },
    { board: "ABC", no: "123", price: 10, set: 120 * k }, { board: "ABC", no: "450", price: 60, set: 6 * k }, { board: "3DBox", no: "123", price: 30, set: 3 },
    { board: "DABC", no: "1234", price: 100, set: 8 * k }, { board: "4DBox", no: "1234", price: 20, set: 2 },
  ];

  before(async () => {
    await db.initTables();
    const login = async (identifier, password) => (await api("/api/login", "", "POST", { identifier, password })).token;
    for (const n of ["a", "b"]) {
      const id = (await db.createOrganization({ name: `DAY_${n}${stamp}`, slug: `day-${n}${stamp}` })).id;
      orgs.push(id);
      await db.createTenantAdmin(id, `d${n}_${stamp}`, "", hashPassword("dadm-pass-1"));
    }
    adm = await login(`da_${stamp}`, "dadm-pass-1");
    other = await login(`db_${stamp}`, "dadm-pass-1");
    const mgrId = (await api("/api/managers", adm, "POST", { username: `dmgr_${stamp}`, phone: `91762${sfx}`, password: "dmgr-pass-1" })).manager.id;
    const agtId = (await api("/api/agents", adm, "POST", { username: `dagt_${stamp}`, phone: `91763${sfx}`, password: "dagt-pass-1" })).agent.id;
    await api("/api/groups", adm, "POST", { code: G, times: ["8PM", "1PM", "3PM", "6PM"], managerIds: [mgrId], agentIds: [agtId] });
    await api("/api/groups", adm, "POST", { code: G2, times: ["1PM", "3PM"] });
    await api("/api/groups", adm, "POST", { code: G3, times: ["1PM", "3PM", "6PM"] });
    mgr = await login(`dmgr_${stamp}`, "dmgr-pass-1");
    agt = await login(`dagt_${stamp}`, "dagt-pass-1");
    await session("8", G, "8PM", bets(3));
    await session("1", G, "1PM", bets(1));
    await session("3", G, "3PM", bets(2));
    await session("6", G, "6PM", bets(1), { count: 2 });
    await session("old", G, "1PM", bets(9), { d: "2026-01-02" });
    await session("b1", G2, "1PM", bets(1));
    await session("c1", G3, "1PM", bets(1));
    await session("c1b", G3, "1PM", bets(2));
    await session("c3", G3, "3PM", null);
    for (const [slot, result] of [["1PM", "1950"], ["3PM", "0428"], ["8PM", "7711"], ["6PM", "1234"]]) await api("/api/slot-results", adm, "PUT", { date, slot, result });
  });
  after(async () => {
    try { ws?.close(); proc?.kill(); } catch {}
    await sleep(400);
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    for (const sid of Object.values(sids)) { const s = await db.getSessionById(sid); try { if (s?.model_excel_path) fs.unlinkSync(s.model_excel_path); } catch {} }
    for (const o of orgs) await db.deleteOrganization(o);
    await db.pool.end();
  });

  it("matches each individual bill and adds them up", async () => {
    const d = await api(url(), adm);
    assert.equal(d.groupCode, G);
    assert.equal(d.date, date);
    assert.deepEqual(d.draws.map((x) => [x.slot, x.sessionId, x.result4d]), [["1PM", sids["1"], "1950"], ["3PM", sids["3"], "0428"], ["8PM", sids["8"], "7711"]]);
    assert.deepEqual(d.pending, ["6PM"]);
    const total = { qty: 0, tRate: 0, prize: 0, balance: 0 };
    for (const x of d.draws) {
      const one = await api(`/api/sessions/${x.sessionId}/final-bill`, adm);
      assert.deepEqual(x.report, one.report);
      assert.equal(x.report.rows.length, 16, "the data keeps every row");
      for (const k in total) total[k] += one.report.subTotal[k];
    }
    for (const k in total) assert.ok(Math.abs(d.grandTotal[k] - total[k]) < 1e-6, k);
    const overall = (await api(`/api/reports/kl-summary?from=${date}&group=${G}`, adm)).overall;
    for (const k in total) assert.equal(d.grandTotal[k], overall[k], k);
  });

  it("uses the rates each bill was frozen with", async () => {
    const before1 = (await api(url(), adm)).grandTotal;
    await api(`/api/groups/${G}/rates`, adm, "PUT", { rates: { "1D": 12 } });
    const d = await api(url(), adm);
    assert.deepEqual(d.grandTotal, before1);
    assert.equal(d.ratesOutdated, true);
    assert.equal((await api(url(), agt)).ratesOutdated, false);
  });

  it("counts repeated sessions in a slot and draws still awaiting a result", async () => {
    const c = await api(url(G3), adm);
    assert.deepEqual(c.draws.map((x) => x.sessionId), [sids.c1, sids.c1b]);
    assert.deepEqual(c.pending, ["3PM"]);
    assert.deepEqual((await api(`/api/dashboard/groups/${G3}/slot-detail?date=${date}`, adm)).dailyBill, { ready: 2, total: 3 });
    const old = await api(url(G, "2026-01-02"), adm);
    assert.equal(old.draws[0].hasResult, false);
    assert.deepEqual(old.grandTotal, { qty: 0, tRate: 0, prize: 0, balance: 0 });
  });

  it("rejects empty days, bad input and users without access", async () => {
    const none = await call(url(G, "2020-01-01"), adm);
    assert.equal(none.status, 404);
    assert.equal(none.data.code, "NO_VALIDATED_BILLS");
    assert.equal((await call(url(G, "2026-99-99"), adm)).status, 400);
    assert.equal((await call(url(G, `${date}&date=${date}`), adm)).status, 400);
    assert.equal((await call(url("NOPE_X"), adm)).status, 404);
    assert.equal((await call(url("%00"), adm)).status, 404);
    assert.equal((await call(url(G.toLowerCase()), adm)).status, 200);
    assert.equal((await call(url(), "")).status, 401);
    assert.equal((await call(url(), other)).status, 404);
    for (const t of [mgr, agt]) {
      assert.equal((await call(url(), t)).status, 200);
      assert.equal((await call(url(G2), t)).status, 403);
    }
    await api("/api/settings/permissions", adm, "POST", { permissions: { agent: { final_bill: false } } });
    assert.equal((await call(url(), agt)).status, 403);
    await api("/api/settings/permissions", adm, "POST", { permissions: { agent: { final_bill: true } } });
  });

  describe("in the browser", { skip: !BROWSER || typeof WebSocket === "undefined" ? "needs Chrome/Edge and Node 22+" : false }, () => {
    const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(q({ id, method, params })); });
    async function js(expr) {
      const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    }
    async function until(expr) {
      for (let i = 0; i < 150; i++) { try { if (await js(expr)) return; } catch {} await sleep(80); }
      assert.fail(`timed out waiting for ${expr}`);
    }
    const viewport = (width, height) => cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    const click = async (s) => { await until(`!!__t.vis(${q(s)})`); await js(`__t.vis(${q(s)}).click()`); };
    const cells = (s) => js(`[...document.querySelectorAll(${q(s + " td")})].map((c) => c.textContent.trim()).filter(Boolean)`);
    const save = (name, b64) => process.env.SHOT_DIR && fs.writeFileSync(path.join(process.env.SHOT_DIR, name + ".png"), Buffer.from(b64, "base64"));
    const shot = async (name) => { await sleep(350); save(name, (await cdp("Page.captureScreenshot")).data); };
    const png = async (name, data) => save(name, await js(`drawKlBillCanvas(${q(data)}).toDataURL().split(",")[1]`));
    async function go(p, token, role) {
      await cdp("Page.navigate", { url: BASE + "/privacy.html" });
      await until(`location.pathname === "/privacy.html" && document.readyState === "complete"`);
      await js(`localStorage.clear(); localStorage.setItem("authToken", ${q(token)}); localStorage.setItem("userRole", ${q(role)})`);
      await cdp("Page.navigate", { url: BASE + p });
      await until(`location.pathname !== "/privacy.html" && document.readyState === "complete" && !document.getElementById("appSplash")`);
    }
    const DAY = '[data-bill-action="daily-bill"]';
    const nums = (t) => [t.qty, t.tRate, t.prize, t.balance].map(formatBillNumber);
    let day;

    before(async () => {
      day = await api(url(), adm);
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-day-"));
      proc = spawn(BROWSER, ["--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: "ignore" });
      let port;
      for (let i = 0; i < 100 && !port; i++) { await sleep(100); try { port = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch {} }
      ws = new WebSocket((await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page").webSocketDebuggerUrl);
      await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
      ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); }
        if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
      };
      await cdp("Page.enable");
      await cdp("Runtime.enable");
      await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
        window.__t = { vis(s) { return [...document.querySelectorAll(s)].find((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden"); } };
        Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true });
        Object.defineProperty(navigator, "share", { value: async (d) => { window.__shared = d.files[0].name; }, configurable: true });
        window.__drawn = [];
        const f = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (t, ...a) { __drawn.push(String(t)); return f.call(this, t, ...a); };` });
      await viewport(1440, 900);
    });

    it("admin opens the full day from the group page and shares it", async () => {
      await go(`/group/${G}`, adm, "admin");
      await until(`!!__t.vis(${q("#groupSlotsResultsBar " + DAY)})`);
      await shot("day-page");
      await click(DAY);
      await until(`!!__t.vis(".kl-bill-grand")`);
      assert.deepEqual(await js(`[...document.querySelectorAll(".kl-draw-name")].map((e) => e.textContent.trim())`), ["1PM Draw", "3PM Draw", "8PM Draw"]);
      assert.deepEqual((await cells(".kl-bill-grand")).slice(1), nums(day.grandTotal));
      assert.deepEqual((await cells(".kl-bill-subtotal")).filter((c) => !/Sub Total/.test(c)), day.draws.flatMap((x) => nums(x.report.subTotal)));
      assert.equal(await js(`document.querySelectorAll(".kl-col-ticket").length`), day.draws.reduce((n, x) => n + x.report.rows.filter((r) => r.qty).length, 0));
      await click("#inAppFinalBillShareBtn:not(:disabled)");
      assert.equal(await js("window.__shared"), `Daily_Report_${G}_${formatBillDate(date)}_Full_Day.png`);
      await shot("day-desktop");
      await js(`document.documentElement.dataset.theme = "dark"`);
      await shot("day-dark");
      await js(`document.documentElement.dataset.theme = "light"`);
      await viewport(800, 600);
      await cdp("Emulation.setEmulatedMedia", { media: "print" });
      assert.ok(await js(`document.getElementById("klBillPrintableArea").getBoundingClientRect().top >= 0`), "a long bill starts on the page");
      assert.ok(await js(`(c => c.scrollHeight <= c.clientHeight + 1 && getComputedStyle(c).overflowY === "visible")(document.querySelector(".kl-bill-modal-card"))`), "printing is not clipped");
      await cdp("Emulation.setEmulatedMedia", { media: "" });
      await viewport(1440, 900);
      await js(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      assert.ok(!(await js(`!!__t.vis("#inAppFinalBillModal")`)));
    });

    it("the image carries the same content as the screen", async () => {
      await js(`__drawn.length = 0; drawKlBillCanvas(${q(day)}); true`);
      const drawn = await js("__drawn");
      for (const t of ["Daily Report", formatBillDate(date), G, "1PM Draw", "0428", "Grand Total", ...nums(day.grandTotal)]) assert.ok(drawn.includes(t), `image shows ${t}`);
      assert.ok(!drawn.includes("3D_30") && !drawn.includes(date) && !drawn.some((t) => /KL Report|older rates/.test(t)));
      await png("day-image", day);
      await png("one-image", await api(`/api/sessions/${sids["1"]}/final-bill`, adm));
      await png("wait-image", await api(url(G, "2026-01-02"), adm));
      const huge = { ...day, groupCode: "G".repeat(40), draws: Array.from({ length: 24 }, (_, i) => ({ ...day.draws[0], sessionId: i,
        report: { ...day.draws[0].report, rows: day.draws[0].report.rows.map((r) => ({ ...r, qty: 1234567, tRate: 123456789.25, prize: 987654321, balance: -864197531.75 })) } })) };
      const [w, h] = await js(`(c => [c.width, c.height])(drawKlBillCanvas(${q(huge)}))`);
      assert.ok(w * h <= 16e6 && h <= 16000, `canvas stays within phone limits (${w}x${h})`);
      await png("huge-image", { ...huge, draws: huge.draws.slice(0, 1) });
    });

    it("switches between one draw and the full day", async () => {
      await click(`[data-bill-action="final-bill"][data-session-id="${sids["1"]}"]`);
      await until(`!!__t.vis("#inAppFullDayBtn")`);
      assert.match(await js(`document.getElementById("klBillPrintableArea").innerText`), new RegExp(formatBillDate(date)));
      assert.notEqual(await js(`getComputedStyle(document.querySelector(".kl-bill-table td + td")).borderLeftWidth`), "0px");
      await shot("one-desktop");
      await click("#inAppFullDayBtn");
      await until(`!!__t.vis(".kl-bill-grand")`);
      await click("#inAppOneDrawBtn");
      await until(`!!__t.vis("#inAppFullDayBtn") && !__t.vis(".kl-bill-grand")`);
      await click("#inAppFinalBillShareBtn:not(:disabled)");
      assert.equal(await js("window.__shared"), `Daily_Report_${G}_${formatBillDate(date)}_1PM.png`);
    });

    it("fits a phone screen", async () => {
      await viewport(375, 740);
      for (const [name, open] of [["one", `openFinalBillModal(${sids["1"]})`], ["day", `openDailyBillModal(${q(G)}, ${q(date)})`]]) {
        await js(open);
        await sleep(300);
        assert.ok(await js(`(w => w.scrollWidth <= w.clientWidth + 1)(document.querySelector(".kl-bill-table-wrap"))`), `${name}: all columns visible`);
        assert.ok(await js(`(b => b.scrollWidth <= b.clientWidth + 1)(document.getElementById("inAppFinalBillBody"))`));
        await shot(name + "-mobile");
      }
      await click("#inAppFinalBillClose");
      assert.ok(await js(`!!__t.vis(${q(DAY)}) && document.documentElement.scrollWidth <= innerWidth + 1`));
      await shot("day-page-mobile");
      await viewport(1440, 900);
    });

    it("hides the button on a day without bills", async () => {
      await click('[data-day-step="-1"]');
      await until(`!!__t.vis("#groupSlotCards .slot-card.is-idle") && !!__t.vis("#groupSlotsResultsBar [data-date]")`);
      assert.ok(!(await js(`!!__t.vis(${q(DAY)})`)));
    });

    it("managers and agents reach the full day too", async () => {
      await viewport(1440, 900);
      await go("/manager.html", mgr, "manager");
      await js(`document.querySelector('.sidebar a[data-tab="groups"]').click()`);
      await click(`#managerGroupsTable [data-mgr-open="${G}"]`);
      await click(DAY);
      await until(`!!__t.vis(".kl-bill-grand")`);
      await go("/agent.html", agt, "agent");
      await click(`#dashboardTable ${DAY}`);
      await until(`!!__t.vis(".kl-bill-grand")`);
      assert.deepEqual((await cells(".kl-bill-grand")).slice(1), nums(day.grandTotal));
      await click("#inAppFinalBillClose");
      await js(`document.querySelector('.sidebar a[data-tab="sessions"]').click()`);
      await until(`!!__t.vis(${q("#sessionsTable " + DAY)})`);
      assert.equal(await js(`document.querySelectorAll(${q("#sessionsTable " + DAY)}).length`), 1);
      await click(`#sessionsTable ${DAY}`);
      await until(`!!__t.vis(".kl-bill-grand")`);
      assert.deepEqual(errors, []);
    });
  });
});
