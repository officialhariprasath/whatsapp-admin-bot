// End-to-end browser test of the group page and rates table, driving headless Chrome/Edge over CDP.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const XLSX = require("xlsx");
const db = require("../db");
const { hashPassword } = require("../auth");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const BROWSER = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(url, token, method = "GET", body) {
  const res = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", "x-auth-token": token || "" }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  assert.ok(res.ok, `${method} ${url}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

// Helpers injected into every page.
const HELPERS = `
window.__t = {
  answers: [], asked: [], opened: [],
  vis(s) { return [...document.querySelectorAll(s)].find((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden"); },
  click(s) { const e = this.vis(s); if (!e) throw new Error("not visible: " + s); e.click(); return true; },
  fill(s, v) { const e = this.vis(s); if (!e) throw new Error("not visible: " + s); e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); return true; },
  text(s) { return this.vis(s)?.innerText ?? null; },
};
window.confirm = (m) => { __t.asked.push(m); return __t.answers.length ? __t.answers.shift() : true; };
window.open = (u) => { __t.opened.push(u); return null; };
`;

describe("group page end to end", { skip: !BROWSER || typeof WebSocket === "undefined" ? "needs Chrome/Edge and Node 22+" : false }, () => {
  const stamp = Date.now();
  const sfx = String(stamp).slice(-5);
  let G = `E2E_${sfx}`;
  const G2 = `E2EB_${sfx}`;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  let orgId, adm, mgr, agt, mgrId, sid, proc, dir, ws, seq = 0;
  const pending = new Map();
  const errors = [];

  const cdp = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  async function js(expr) {
    const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  }
  async function until(expr, ms = 8000) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try { last = await js(expr); if (last) return last; } catch (e) { last = e.message; }
      await sleep(80);
    }
    assert.fail(`timed out waiting for ${expr} (last: ${last})`);
  }
  const q = JSON.stringify;
  const click = async (s) => { await until(`!!__t.vis(${q(s)})`); await js(`__t.click(${q(s)})`); };
  const fill = (f, v) => js(`__t.fill(${q(`[data-field="${f}"]`)}, ${q(v)})`);
  const text = (s) => js(`__t.text(${q(s)})`);
  const shown = (s) => js(`!!__t.vis(${q(s)})`);
  const answer = (...a) => js(`__t.answers.push(...${q(a)})`);
  const nav = (tab) => js(`document.querySelector('.sidebar a[data-tab="${tab}"]').click()`);
  const row = (b) => js(`[...__t.vis('tr[data-band="${b}"]').querySelectorAll("td")].map((c) => c.innerText.trim())`);
  const at = (p) => until(`location.pathname === ${q(p)}`);
  const viewport = (width, height) => cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  async function go(p, token, role) {
    await cdp("Page.navigate", { url: BASE + "/privacy.html" });
    await until(`location.pathname === "/privacy.html" && document.readyState === "complete"`);
    if (token) await js(`localStorage.clear(); localStorage.setItem("authToken", ${q(token)}); localStorage.setItem("userRole", ${q(role)})`);
    await cdp("Page.navigate", { url: BASE + p });
    await until(`location.pathname !== "/privacy.html" && document.readyState === "complete" && !document.getElementById("appSplash")`, 15000);
  }
  const overrides = async () => (await api(`/api/groups/${G}/rates`, adm)).overrides;
  const bill = () => api(`/api/sessions/${sid}/final-bill`, adm);
  const stubShare = () => js(`Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true });
    Object.defineProperty(navigator, "share", { value: async (d) => { window.__shared = d.files[0].name; }, configurable: true }); true`);
  const shareBill = async () => {
    await until(`!!__t.vis("#inAppFinalBillShareBtn:not(:disabled)")`);
    await click("#inAppFinalBillShareBtn");
    assert.equal(await js("window.__shared"), `Daily_Report_${G}_${date.slice(8)}-${date.slice(5, 7)}-${date.slice(2, 4)}_8PM.png`);
    await click("#inAppFinalBillClose");
  };
  const shareFromPortal = async () => {
    await stubShare();
    await js(`openFinalBillModal(${sid})`);
    await shareBill();
  };
  const save = async () => { await click("[data-rates-save]"); await until(`!!__t.vis("[data-rates-edit]")`); };

  before(async () => {
    await db.initTables();
    orgId = (await db.createOrganization({ name: `E2E_${stamp}`, slug: `e2e-${stamp}` })).id;
    await db.createTenantAdmin(orgId, `eadm_${stamp}`, "", hashPassword("eadm-pass-1"));
    const login = async (identifier, password) => (await api("/api/login", "", "POST", { identifier, password })).token;
    adm = await login(`eadm_${stamp}`, "eadm-pass-1");
    mgrId = (await api("/api/managers", adm, "POST", { username: `emgr_${stamp}`, phone: `91752${sfx}`, password: "emgr-pass-1" })).manager.id;
    const agtId = (await api("/api/agents", adm, "POST", { username: `eagt_${stamp}`, phone: `91753${sfx}`, password: "eagt-pass-1" })).agent.id;
    await api("/api/groups", adm, "POST", { code: G, times: ["8PM"], managerIds: [mgrId], agentIds: [agtId] });
    await api("/api/groups", adm, "POST", { code: G2, times: ["1PM"] });
    mgr = await login(`emgr_${stamp}`, "emgr-pass-1");
    agt = await login(`eagt_${stamp}`, "eagt-pass-1");
    sid = await db.createSession(G, "8PM", `91754${sfx}`, date);
    await db.endSession(sid, null);
    const wb = XLSX.readFile(path.join(__dirname, "..", "template_excel", "lottery_output.xlsm"), { bookVBA: true });
    wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet([["SI.NO", "Input", "Confidence", "board", "no", "price", "set"], [1, "A 9", 0.9, "A", "9", 12, 10]]);
    const fd = new FormData();
    fd.append("file", new Blob([XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true })]), "b.xlsm");
    assert.equal((await fetch(`${BASE}/api/sessions/${sid}/model-excel?force=1`, { method: "POST", headers: { "x-auth-token": adm }, body: fd })).status, 200);
    await api(`/api/sessions/${sid}/validation/1`, adm, "PUT", { rows: [{ board: "A", no: "9", price: 12, set: 10 }] });
    await api("/api/slot-results", adm, "PUT", { date, slot: "8PM", result: "1950" });

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-e2e-"));
    proc = spawn(BROWSER, ["--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: "ignore" });
    let port;
    for (let i = 0; i < 100 && !port; i++) { await sleep(100); try { port = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch {} }
    const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); }
      if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
      if (d.method === "Page.javascriptDialogOpening") cdp("Page.handleJavaScriptDialog", { accept: true });
    };
    await cdp("Page.enable");
    await cdp("Runtime.enable");
    await cdp("Page.addScriptToEvaluateOnNewDocument", { source: HELPERS });
    await viewport(1440, 900);
  });

  after(async () => {
    try { ws?.close(); proc?.kill(); } catch {}
    await sleep(500);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    if (sid) {
      const s = await db.getSessionById(sid);
      for (const p of [s?.model_excel_path, path.join(__dirname, "..", "uploads", "validated_excels", `validated_${sid}.xlsm`)]) try { if (p) fs.unlinkSync(p); } catch {}
    }
    if (orgId) await db.deleteOrganization(orgId);
    await db.pool.end();
  });

  it("serves the group page at new and old addresses", async () => {
    for (const p of [`/group/${G}`, `/group/${G}/slots`, `/group/${G}/rates`]) assert.equal((await fetch(BASE + p)).status, 200, p);
    assert.equal((await fetch(`${BASE}/group/${G}/other`)).status, 404);
  });

  it("the groups list offers only Report, on desktop and mobile", async () => {
    await go("/", adm, "admin");
    await nav("groups");
    await until(`!!__t.vis('#groupsTable [data-code="${G}"]')`);
    const acts = (root) => js(`[...new Set([...document.querySelectorAll("${root} [data-group-action]")].map((b) => b.dataset.groupAction))]`);
    assert.deepEqual(await acts("#groupsTable"), ["report"]);
    await click(`#groupsTable [data-code="${G}"]`);
    assert.match(await js("__t.opened[0]"), new RegExp(`/api/report/group/${G}`));
    assert.equal(await js("location.pathname"), "/", "report does not open the group");
    assert.equal((await fetch(BASE + (await js("__t.opened[0]")))).status, 200);
    await viewport(375, 740);
    await until(`!!__t.vis('#groupsCards [data-code="${G}"]')`);
    assert.deepEqual(await acts("#groupsCards"), ["report"]);
    await click(`#groupsCards article[data-open-group="${G}"] h3`);
    await at(`/group/${G}`);
    await click('[data-group-view="rates"]');
    await until(`!!__t.vis("[data-rates-edit]")`);
    assert.ok(await js("document.documentElement.scrollWidth <= innerWidth + 1"), "no sideways page scroll on mobile");
    await click("[data-rates-edit]");
    assert.ok(await js("document.documentElement.scrollWidth <= innerWidth + 1"), "no sideways page scroll while editing on mobile");
    await click("[data-rates-cancel]");
    await click('.topbar button[onclick="closeGroupSlotsPage()"]');
    await at("/");
    await viewport(1440, 900);
  });

  it("opens /group/<name> with slots, edit, delete and rates inside", async () => {
    await click(`#groupsTable [data-open-group="${G}"]`);
    await at(`/group/${G}`);
    assert.equal(await text("#groupSlotPageTitle"), G);
    assert.ok(!(await shown("#pageTitle")), "group name is shown once");
    await until(`!!__t.vis('#groupSlotCards [data-bill-action="final-bill"]')`);
    assert.equal(await text("#groupPageSummary"), "1 of 1 slot used");
    assert.ok(!(await shown('[data-day-step="0"]')));
    await click('[data-day-step="-1"]');
    await until(`!!__t.vis("#groupSlotCards .slot-card.is-idle")`);
    assert.equal(await text("#groupPageSummary"), "No sessions yet · 1 slot");
    await click('[data-day-step="1"]');
    await click('[data-day-step="1"]');
    await click('[data-day-step="-1"]');
    await until(`!!__t.vis('#groupSlotCards [data-bill-action="final-bill"]')`);
    await js(`__t.fill("#groupSlotPageDate", "2020-01-01")`);
    await until(`!!__t.vis("#groupSlotCards .slot-card.is-idle")`);
    await click('[data-day-step="0"]');
    assert.equal(await js(`document.getElementById("groupSlotPageDate").value`), date);
    await js(`__t.fill("#groupSlotPageDate", "")`);
    assert.equal(await js(`document.getElementById("groupSlotPageDate").value`), date);
    const strip = '#groupSlotsResultsBar [data-date]';
    await until(`!!__t.vis('${strip}[data-date="${date}"]')`);
    await js(`window.__f = window.fetch; window.fetch = async (u, o) => {
      if (String(u).includes("/api/slot-results?date=2020-01-02")) await new Promise((r) => setTimeout(r, 900));
      if (String(u).includes("/api/slot-results?date=2020-01-03")) return new Response("{}", { status: 500 });
      if (String(u).includes("slot-detail?date=2020-01-04")) { await new Promise((r) => setTimeout(r, 700)); throw new Error("offline"); }
      return __f(u, o); }; true`);
    await js(`__t.fill("#groupSlotPageDate", "2020-01-02")`);
    await until(`!!__t.vis("#groupSlotCards .slot-card.is-idle")`);
    assert.ok(!(await shown(strip)), "previous day's results are cleared");
    await click('[data-day-step="0"]');
    await until(`!!__t.vis('${strip}[data-date="${date}"]')`);
    await sleep(1100);
    assert.ok(!(await shown(`${strip}:not([data-date="${date}"])`)), "late results for another day are ignored");
    await js(`__t.fill("#groupSlotPageDate", "2020-01-03")`);
    await until(`!!__t.vis('#groupSlotsResultsBar [role="alert"]')`);
    await js(`__t.fill("#groupSlotPageDate", "2020-01-04")`);
    assert.equal(await js(`document.getElementById("groupPageSummary").textContent`), "");
    await click('[data-day-step="0"]');
    await until(`!!__t.vis('#groupSlotCards [data-bill-action="final-bill"]')`);
    await sleep(900);
    assert.ok(await shown('#groupSlotCards [data-bill-action="final-bill"]'), "late failure for another day is ignored");
    await js("window.fetch = __f; true");
    await viewport(375, 740);
    assert.ok(await js("document.documentElement.scrollWidth <= innerWidth + 1"), "slots fit on mobile");
    await viewport(1440, 900);
    assert.ok(await shown("#groupPageEdit") && await shown("#groupPageDelete"));
    assert.ok(!(await shown("#groupPageRates")));
    await stubShare();
    await click('#groupSlotCards [data-bill-action="final-bill"]');
    await until(`document.getElementById("inAppFinalBillModal")?.classList.contains("show")`);
    await shareBill();
  });

  // Feeds the page four slots built from the real session, so every state can be measured.
  const layout = async (used, shot, extra = {}) => {
    await js(`(async () => {
      window.__real ||= window.fetch;
      const url = "/api/dashboard/groups/${G}/slot-detail?date=${date}";
      const real = await (await __real(url, { headers: { "x-auth-token": localStorage.getItem("authToken") } })).json();
      const base = { ...real.slots.find((s) => s.session).session, has_excel: true, owner_phone: "919000000205", message_count: 171, total_si: 171, approved_si: 171, edited_si: 14 };
      const states = [{}, { slot_result: null }, { is_validated: false, validated_at: null, approved_si: 20 }, { has_model_excel: false, model_excel_path: null, model_uploaded_at: null, is_validated: false, validated_at: null, approved_si: 0, total_si: 0 }];
      const body = { ...real, slots: ["1PM", "3PM", "6PM", "8PM"].map((slot, i) => ({ slot, session: i < ${used} ? { ...base, ...states[i], ...${JSON.stringify(extra)} } : null })) };
      window.fetch = async (u, o) => String(u).includes("slot-detail") ? new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }) : __real(u, o);
      await reloadGroupSlotsPage();
    })()`);
    await sleep(100);
    if (shot && process.env.SHOT_DIR) { await sleep(500); fs.writeFileSync(path.join(process.env.SHOT_DIR, shot + ".png"), Buffer.from((await cdp("Page.captureScreenshot")).data, "base64")); }
    return js(`(() => {
      const cards = [...document.querySelectorAll("#groupSlotCards .slot-card")], r = cards.map((c) => c.getBoundingClientRect());
      const spill = cards.flatMap((c, i) => [...c.querySelectorAll("button, .kl-accuracy-badge, dd, .badge")].filter((e) => {
        const b = e.getBoundingClientRect(); return b.right > r[i].right + 1 || b.left < r[i].left - 1 || e.scrollWidth > e.clientWidth + 1;
      }).map((e) => e.innerText.trim()));
      return { cols: new Set(r.map((b) => Math.round(b.left))).size, rows: new Set(r.map((b) => Math.round(b.top))).size, width: Math.round(r[0].width),
        bottom: Math.round(Math.max(...r.map((b) => b.bottom))), idle: r.filter((b, i) => cards[i].classList.contains("is-idle")).map((b) => Math.round(b.height)), spill };
    })()`);
  };
  const checkLayout = async (who) => {
    try { await measureLayout(who); } finally { await js("window.fetch = window.__real || window.fetch; true"); await viewport(1440, 900); await js("reloadGroupSlotsPage()"); }
  };
  const measureLayout = async (who) => {
    for (const [w, h, cols] of [[1920, 1080, 4], [1440, 900, 4], [1366, 768, 4], [1280, 720, 4], [1024, 768, 2], [800, 700, 2]]) {
      await viewport(w, h);
      const empty = await layout(0), mixed = await layout(1, w === 1366 && who + "-mixed"), full = await layout(4, w === 1366 && who + "-full");
      for (const l of [empty, mixed, full]) {
        assert.equal(l.cols, cols, `${who} ${w}px columns`);
        assert.equal(l.width, empty.width, `${who} ${w}px keeps the same card width`);
        assert.deepEqual(l.spill, [], `${who} ${w}px content fits its card`);
      }
      if (cols === 4) {
        assert.equal(full.rows, 1);
        assert.ok(full.bottom <= h, `${who} ${w}x${h}: all four sessions visible without scrolling (bottom ${full.bottom})`);
      }
    }
    for (const w of [800, 1280]) {
      await viewport(w, 800);
      assert.deepEqual((await layout(4, "", { total_si: 1710, approved_si: 1710, edited_si: 140, has_bill: true })).spill, [], `${who} ${w}px large counts and bill image fit`);
    }
    await viewport(700, 800);
    assert.equal((await layout(1)).cols, 1, "tablets keep the stacked layout");
    await viewport(375, 740);
    assert.ok(await layout(4) && await js("document.documentElement.scrollWidth <= innerWidth + 1"));
    const m = await layout(1, who + "-mobile");
    assert.equal(m.cols, 1);
    assert.ok(m.idle.every((x) => x < 80), "mobile keeps compact idle rows");
  };

  it("desktop shows time slots side by side whether or not they have sessions", () => checkLayout("admin"));

  it("rates start read-only and validate while editing", async () => {
    await click('[data-group-view="rates"]');
    await at(`/group/${G}/rates`);
    await until(`!!__t.vis("[data-rates-edit]")`);
    assert.ok(!(await shown("#groupPageSlots")) && !(await shown("#groupSlotPageDate")));
    assert.equal(await js(`document.querySelectorAll("#groupPageRates input").length`), 0);
    assert.deepEqual(await row("1D"), ["10.4–13", "10.4", "–", "100", "–", "–", "–"]);
    await click("[data-rates-edit]");
    assert.equal(await js(`document.querySelectorAll("#groupPageRates [data-field]").length`), 60);
    assert.ok(await js(`__t.vis("[data-rates-save]").disabled`));
    await viewport(1366, 850);
    assert.ok(await js(`(w => w.scrollWidth <= w.clientWidth + 1)(__t.vis(".rates-table-wrap"))`), "edit table fits a 1366px screen");
    await viewport(1440, 900);
    for (const [f, v, re] of [["prizes.1D.minPrice", "20", /minimum price/], ["prizes.3D_10.maxPrice", "20", /overlap/], ["rates.1D", "", /enter a number/], ["rates.1D", "-3", /enter a number/]]) {
      const old = await js(`__t.vis('[data-field="${f}"]').value`);
      await fill(f, v);
      assert.match(await text(".rates-errors"), re);
      assert.ok(await js(`__t.vis("[data-rates-save]").disabled`));
      await fill(f, old);
    }
    assert.ok(!(await shown(".rates-errors")));
  });

  it("unsaved edits are protected and can be discarded", async () => {
    await fill("rates.1D", "99");
    await answer(false); await click('[data-group-view="slots"]');
    await answer(false); await click('.topbar button[onclick="closeGroupSlotsPage()"]');
    await answer(false); await nav("dashboard");
    await answer(false); await js("history.back()");
    await until("__t.answers.length === 0");
    await at(`/group/${G}/rates`);
    await js("refreshVisibleView()");
    assert.equal(await js(`__t.vis('[data-field="rates.1D"]').value`), "99", "live refresh keeps edits");
    await answer(false); await click("[data-rates-save]");
    await answer(false); await click("[data-rates-cancel]");
    assert.ok(await shown("[data-rates-save]"));
    await click("[data-rates-cancel]");
    await until(`!!__t.vis("[data-rates-edit]")`);
    assert.deepEqual(await overrides(), { rates: {}, prizes: {} });
  });

  it("saved values reach the bill only after re-approval", async () => {
    await click("[data-rates-edit]");
    await fill("rates.1D", "12");
    await fill("prizes.1D.win", "150");
    await fill("prizes.1D.maxPrice", "14");
    await fill("rates.4D_Box100", "80");
    assert.match(await text(".rates-count"), /4 unsaved/);
    await save();
    assert.deepEqual(await overrides(), { rates: { "1D": 12, "4D_Box100": 80 }, prizes: { "1D": { win: 150, maxPrice: 14 } } });
    assert.deepEqual((await row("1D")).slice(0, 4), ["10.4–14", "12", "–", "150"]);
    assert.match(await text(".rates-status"), /4 custom values/);
    assert.deepEqual((await bill()).report.subTotal, { qty: 10, tRate: 104, prize: 1000, balance: -896 });
    await click('[data-group-view="slots"]');
    await click('#groupSlotCards [data-bill-action="validate"]');
    await click("#klValApproveBtn");
    for (let i = 0; i < 50 && (await bill()).ratesOutdated; i++) await sleep(100);
    assert.deepEqual((await bill()).report.subTotal, { qty: 10, tRate: 120, prize: 1500, balance: -1380 });
    await click("#klValCloseBtn");
  });

  it("a range that excludes the bet price is reflected in the bill", async () => {
    await click('[data-group-view="rates"]');
    await click("[data-rates-edit]");
    await fill("prizes.1D.maxPrice", "11");
    await save();
    await api(`/api/sessions/${sid}/validation/1`, adm, "PUT", { rows: [{ board: "A", no: "9", price: 12, set: 10 }] });
    assert.equal((await bill()).skippedRows, 1);
    await click("[data-rates-edit]");
    await click('[data-reset-field="prizes.1D.maxPrice"]');
    await save();
    assert.deepEqual((await overrides()).prizes, { "1D": { win: 150 } });
  });

  it("editing and renaming the group keeps the page and its rates", async () => {
    await click("[data-rates-edit]");
    await fill("rates.2D", "11");
    await click("#groupPageEdit");
    await until(`document.getElementById("editModal").classList.contains("show")`);
    await js(`__t.fill("#editCode", ${q(G + "Y")})`);
    await answer(false);
    await click('#editModal button[onclick="saveEditGroup()"]');
    await until("__t.answers.length === 0");
    assert.ok(await db.getGroup(G), "declining keeps the old name");
    await js("closeModal()");
    assert.equal(await js(`__t.vis('[data-field="rates.2D"]').value`), "11");
    await click("[data-rates-cancel]");
    await click("#groupPageEdit");
    await until(`document.getElementById("editModal").classList.contains("show")`);
    assert.equal(await js(`document.querySelectorAll("#editGroupManagerCheckboxes input:checked").length`), 1);
    await js(`__t.fill("#editCode", ${q(G2)})`);
    await click('#editModal button[onclick="saveEditGroup()"]');
    await until(`/exists/i.test(document.getElementById("toast").textContent)`);
    const next = `${G}X`;
    await js(`__t.fill("#editCode", ${q(next.toLowerCase())}); document.querySelector('#editCheckboxes input[value="1PM"]').checked = true`);
    await click('#editModal button[onclick="saveEditGroup()"]');
    await at(`/group/${next}/rates`);
    G = next;
    assert.equal(await text("#groupSlotPageTitle"), G);
    await until(`/3 custom values/.test(__t.text(".rates-status") || "")`);
    await click('[data-group-view="slots"]');
    await until(`document.querySelectorAll("#groupSlotCards .slot-card").length === 2`);
  });

  it("deep links, legacy links and unknown groups work", async () => {
    await go(`/group/${G.toLowerCase()}/slots`);
    await until(`__t.text("#groupSlotPageTitle") === ${q(G)}`);
    await go(`/group/${G}/rates`);
    await until(`!!__t.vis("[data-rates-edit]")`);
    await click('.topbar button[onclick="closeGroupSlotsPage()"]');
    await at("/");
    await until(`!!__t.vis("#groupsTable")`);
    assert.ok((await shown("#pageTitle")) && !(await shown("#groupSlotPageTitle")) && !(await shown("#groupDateNav")));
    await go("/group/DOES_NOT_EXIST/rates");
    await at("/");
    assert.ok(!(await shown("#page-group-slots")));
  });

  it("default rates use the same table and flow to groups", async () => {
    await nav("settings");
    await click('[data-settings-panel="rates"]');
    await click("#ratesSettingsGrid [data-rates-edit]");
    await fill("rates.2D", "9.5");
    await save();
    assert.equal((await api("/api/settings/rates", adm)).defaultConfig.rates["2D"], 9.5);
    await click("#ratesSettingsGrid [data-rates-edit]");
    await fill("rates.2D", "8");
    await answer(false);
    await click(`[data-open-rates="${G}"]`);
    assert.equal(await js("location.pathname"), "/");
    await click(`[data-open-rates="${G}"]`);
    await at(`/group/${G}/rates`);
    await until(`!!__t.vis("[data-rates-edit]")`);
    assert.equal((await row("2D"))[1], "9.5");
    assert.equal((await row("1D"))[1], "12");
    await click("[data-rates-reset-all]");
    await until(`/Using all defaults/.test(__t.text(".rates-status") || "")`);
    await nav("settings");
    await until(`/Every group/.test(__t.text("#ratesCustomGroups") || "")`);
  });

  it("a slow save cannot leak into another group's table", async () => {
    await nav("groups");
    await click(`#groupsTable [data-open-group="${G}"]`);
    await click('[data-group-view="rates"]');
    await click("[data-rates-edit]");
    await js(`window.__f = window.fetch; window.fetch = async (u, o) => { if (o?.method === "PUT") await new Promise((r) => setTimeout(r, 1200)); return __f(u, o); }; true`);
    await fill("rates.1D", "13");
    await click("[data-rates-save]");
    await click('[data-group-view="slots"]');
    assert.ok(await shown("#groupPageRates"), "cannot leave mid-save");
    await js(`openGroupSlotDetail(${q(G2)}, "rates")`);
    await until(`!!__t.vis("[data-rates-edit]")`);
    for (let i = 0; i < 50 && (await overrides()).rates["1D"] !== 13; i++) await sleep(100);
    await sleep(300);
    await js("window.fetch = __f; true");
    assert.equal((await overrides()).rates["1D"], 13);
    assert.equal((await row("1D"))[1], "10.4");
    assert.deepEqual((await api(`/api/groups/${G2}/rates`, adm)).overrides, { rates: {}, prizes: {} });
  });

  it("managers see edit and rates inside the group only when allowed", async () => {
    await go("/manager.html", mgr, "manager");
    await shareFromPortal();
    await nav("groups");
    await until(`!!__t.vis("#managerGroupsTable [data-mgr-report]")`);
    assert.equal(await js(`document.querySelectorAll("#managerGroupsTable td.actions button").length`), 1);
    await click(`#managerGroupsTable [data-mgr-open="${G}"]`);
    await until(`!!__t.vis("#groupSlotCards .slot-card")`);
    await checkLayout("manager");
    assert.ok(!(await shown("#groupPageEdit")) && !(await shown('[data-group-view="rates"]')));
    await api("/api/settings/permissions", adm, "POST", { permissions: { manager: { edit_groups: true, edit_group_rates: true } } });
    await js("refreshVisibleView()");
    await click("#groupPageEdit");
    await until(`document.getElementById("editModal").classList.contains("show")`);
    await js(`document.querySelector('#editCheckboxes input[value="3PM"]').checked = true`);
    await click('button[onclick="saveManagerEditGroup()"]');
    await until(`document.querySelectorAll("#groupSlotCards .slot-card").length === 3`);
    await click('[data-group-view="rates"]');
    await click("[data-rates-edit]");
    await fill("rates.3D_10", "7");
    await save();
    assert.equal((await overrides()).rates["3D_10"], 7);
    await api("/api/settings/permissions", adm, "POST", { permissions: { manager: { edit_groups: false, edit_group_rates: false, excel_download: false } } });
    await js("refreshVisibleView()");
    assert.ok(await shown("#groupPageSlots") && !(await shown("#groupPageRates")) && !(await shown("#groupPageEdit")));
    await click('.topbar button[onclick="closeGroupSlotsPage()"]');
    await until(`!!__t.vis('#managerGroupsTable [data-mgr-open="${G}"]')`);
  });

  it("agents reach rates inside the group only when allowed", async () => {
    await go("/agent.html", agt, "agent");
    await shareFromPortal();
    await nav("groups");
    await until(`!!__t.vis("#groupsTable [data-agt-stats]")`);
    assert.ok(!(await shown("[data-agt-open]")));
    await api("/api/settings/permissions", adm, "POST", { permissions: { agent: { edit_group_rates: true } } });
    await js("refreshVisibleView()");
    await click("[data-agt-open]");
    await click("[data-rates-edit]");
    await fill("prizes.2D.win", "900");
    await save();
    assert.equal((await overrides()).prizes["2D"].win, 900);
    await api("/api/settings/permissions", adm, "POST", { permissions: { agent: { edit_group_rates: false } } });
    await js("refreshVisibleView()");
    await until(`!document.getElementById("page-agent-group")`);
    await api("/api/settings/permissions", adm, "POST", { permissions: { agent: { edit_group_rates: true } } });
    await js("refreshVisibleView()");
    await click("[data-agt-open]");
    await click("#agentGroupBack");
    assert.ok(!(await shown("#agentGroupBack")));
    await click("#groupsTable [data-agt-stats]");
    await until(`__t.text("#pageTitle") === "Group stats"`);
  });

  it("deleting from inside the group returns to the list", async () => {
    await go("/", adm, "admin");
    await nav("groups");
    await click(`#groupsTable [data-open-group="${G2}"]`);
    await until(`!!__t.vis("#groupPageDelete")`);
    await answer(false);
    await click("#groupPageDelete");
    assert.ok(await db.getGroup(G2));
    await click("#groupPageDelete");
    await at("/");
    await until(`!!__t.vis('#groupsTable [data-open-group="${G}"]') && !document.querySelector('#groupsTable [data-open-group="${G2}"]')`);
    assert.equal(await db.getGroup(G2), null);
  });

  it("raised no script errors", () => assert.deepEqual(errors, []));
});
