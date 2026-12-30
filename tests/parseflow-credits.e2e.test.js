// End-to-end browser test of ParseFlow credit alerts, limits and spending.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { startParseflowStub, modelBill } = require("./helpers/parseflow-stub");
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


describe("ParseFlow credits end to end", { skip: !BROWSER || typeof WebSocket === "undefined" ? "needs Chrome/Edge and Node 22+" : false }, () => {
  const stamp = Date.now(), sfx = String(stamp).slice(-6);
  const G = `PFE${sfx}`, USER = `pfe_${stamp}`, PW = "pfe-pass-123";
  const KEY = "pf_live_e2eE2Ee2e1234e2eE2Ee2e5678";
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  let pf, org, adm, mgr, sid, proc, dir, ws, seq = 0;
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
  const text = (s) => js(`__t.text(${q(s)})`);
  const shown = (s) => js(`!!__t.vis(${q(s)})`);
  const answer = (...a) => js(`__t.answers.push(...${q(a)})`);
  const nav = (tab) => js(`document.querySelector('.sidebar a[data-tab="${tab}"]').click()`);
  const at = (p) => until(`location.pathname === ${q(p)}`);
  const viewport = (width, height) => cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  async function go(p, token, role) {
    await cdp("Page.navigate", { url: BASE + "/privacy.html" });
    await until(`location.pathname === "/privacy.html" && document.readyState === "complete"`);
    if (token) await js(`localStorage.clear(); localStorage.setItem("authToken", ${q(token)}); localStorage.setItem("userRole", ${q(role)})`);
    await cdp("Page.navigate", { url: BASE + p });
    await until(`location.pathname !== "/privacy.html" && document.readyState === "complete" && !document.getElementById("appSplash")`, 15000);
  }
  const shot = async (name) => {
    if (!process.env.E2E_SHOTS) return;
    await sleep(400);
    const { data } = await cdp("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(process.env.E2E_SHOTS, `pf-${name}.png`), Buffer.from(data, "base64"));
  };
  const MODAL = "#creditAlertModal", BANNER = "#creditBanner";
  const has = (s, t) => until(`(__t.text(${q(s)}) || "").includes(${q(t)})`);
  const gone = (s) => until(`!__t.vis(${q(s)})`);
  async function login() {
    await cdp("Page.navigate", { url: BASE + "/login.html" });
    await until(`location.pathname === "/login.html" && document.readyState === "complete"`);
    await js(`__t.fill("#adminIdentifier", ${q(USER)}); __t.fill("#adminPassword", ${q(PW)})`);
    await click("#panelAdmin button.btn-primary");
    await until(`location.pathname !== "/login.html" && document.readyState === "complete" && !document.getElementById("appSplash")`, 15000);
  }
  const logoutUi = async () => { await js("logout()"); await at("/login.html"); };
  const openSettings = async () => { await nav("settings"); await click('[data-settings-panel="plan"]'); await until(`!!__t.vis("#creditLimitInput")`); };
  const upload = () => js(`(() => { triggerModelExcelUpload(${sid}, { showToast });
    const i = document.getElementById("klHiddenModelFileInput"); const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(${q(modelBill().toString("base64"))}), (c) => c.charCodeAt(0))], "b.xlsm"));
    i.files = dt.files; i.onchange(); return true; })()`);
  const fits = (s) => js(`(() => { const r = __t.vis(${q(s)}).getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1; })()`);

  before(async () => {
    pf = await startParseflowStub();
    pf.wallets[KEY] = { credits: 10002 };
    await db.initTables();
    org = (await db.createOrganization({ name: `PFE_${stamp}`, slug: `pfe-${stamp}` })).id;
    await db.createTenantAdmin(org, USER, "", hashPassword(PW));
    const tok = async (identifier) => (await api("/api/login", "", "POST", { identifier, password: PW })).token;
    adm = await tok(USER);
    const m = (await api("/api/managers", adm, "POST", { username: `pfem_${stamp}`, phone: `9196${sfx}11`, password: PW })).manager;
    await api("/api/groups", adm, "POST", { code: G, times: ["1PM"], managerIds: [m.id] });
    mgr = await tok(`pfem_${stamp}`);
    sid = await db.createSession(G, "1PM", `9196${sfx}22`, date);
    for (let i = 0; i < 3; i++) await db.addMessage(sid, "A 9 10");
    await db.endSession(sid, null);
    await api("/api/test/parseflow-enforce", "", "POST", { orgId: org });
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
    const s = sid && await db.getSessionById(sid);
    try { if (s?.model_excel_path) fs.unlinkSync(s.model_excel_path); } catch {}
    if (org) await api("/api/test/parseflow-enforce", "", "POST", { orgId: org, on: false });
    if (org) await db.deleteOrganization(org);
    await db.pool.end();
    await pf.close();
  });

  it("disconnected: alert on login, banner, and blocked upload", async () => {
    await login();
    await has(MODAL, "AI processing");
    await shot("disconnected");
    await click(`${MODAL} [data-credit-close]`);
    await gone(MODAL);
    await has(BANNER, "Excel");
    await upload();
    await has(MODAL, "ParseFlow");
    assert.equal((await db.getSessionById(sid)).model_uploaded_at, null);
    await click(`${MODAL} [data-credit-settings]`);
    await until(`!!__t.vis("#parseflowKeyInput")`);
    await gone(MODAL);
  });

  it("old plan card is gone and pricing opens ParseFlow", async () => {
    const t = await text("#settings-panel-plan");
    assert.doesNotMatch(t, /No plan assigned|Unlimited usage/);
    assert.match(await js(`__t.vis("#parseflowPricingLink").href`), /^https?:\/\/.+\/pricing$/);
    assert.match(await js(`__t.vis("#parseflowPlans a").href`), /console\/checkout\?package=plan-starter/);
  });

  it("connecting clears the alert and spending triggers the low alert", async () => {
    await js(`__t.fill("#parseflowKeyInput", ${q(KEY)})`);
    await click('[data-pf-action="connect"]');
    await has("#parseflowBody", "10,002");
    await gone(BANNER);
    await upload();
    await has(MODAL, "9,999");
    assert.equal(pf.wallets[KEY].credits, 9999);
    const a = await js(`(() => { const a = __t.vis(${q(MODAL + " a")}); return [a.innerText, a.href, a.target, a.rel]; })()`);
    assert.match(a[0], /Recharge/);
    assert.match(a[1], /\/console\/credits$/);
    assert.equal(a[2], "_blank");
    assert.match(a[3], /noopener/);
    await shot("low");
    await until(`!!__t.vis("#inAppValidationModal")`);
    await js(`document.querySelector("#creditAlertModal [data-credit-close]").focus()`);
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await gone(MODAL);
    await sleep(400);
    assert.equal((await db.getSessionById(sid)).approved_si, 0, "Enter must not approve behind the alert");
    assert.ok(await shown("#inAppValidationModal"));
    await go("/");
    await nav("dashboard");
    await has("#statCredits", "9,999");
  });

  it("the alert returns on every login but not on reload", async () => {
    await go("/");
    await has(BANNER, "9,999");
    await sleep(300);
    assert.equal(await shown(MODAL), false);
    for (let i = 0; i < 2; i++) {
      await logoutUi(); await login();
      await has(MODAL, "9,999");
      await click(`${MODAL} [data-credit-close]`);
    }
    await go(`/group/${G}`);
    await has(BANNER, "9,999");
  });

  it("limits can be added, validated and removed", async () => {
    await openSettings();
    await js(`__t.fill("#creditLimitInput", "-4")`);
    await click("[data-pf-limit-add]");
    await has("#creditLimitError", "whole number");
    await js(`__t.fill("#creditLimitInput", "10000")`);
    await click("[data-pf-limit-add]");
    await has("#creditLimitError", "already");
    await js(`__t.fill("#creditLimitInput", "5000")`);
    await click("[data-pf-limit-add]");
    await until(`!!__t.vis('[data-pf-limit-remove="5000"]')`);
    await shot("settings");
    await click('[data-pf-limit-remove="10000"]');
    await gone(BANNER);
    await until(`document.getElementById("statCreditsDetail").textContent.includes("remaining")`);
    await go("/"); await openSettings();
    assert.deepEqual(await js(`[...document.querySelectorAll("[data-pf-limit-remove]")].map((b) => b.dataset.pfLimitRemove)`), ["5000"]);
    await click('[data-pf-limit-remove="5000"]');
    await has("#creditLimitsBody", "off");
  });

  it("fits a phone screen", async () => {
    await api("/api/settings/parseflow/alerts", await js(`localStorage.getItem("authToken")`), "PUT", { limits: [50000, 10000, 5000] });
    await viewport(375, 740);
    await logoutUi(); await login();
    await has(MODAL, "9,999");
    assert.ok(await fits(`${MODAL} .modal-card`));
    await shot("mobile-modal");
    await click(`${MODAL} [data-credit-close]`);
    assert.ok(await fits(BANNER));
    await shot("mobile-banner");
    await openSettings();
    assert.ok(await fits("#creditLimitsBody"));
    await js(`document.getElementById("creditLimitsBody").scrollIntoView()`);
    await shot("mobile-settings");
    await viewport(1440, 900);
  });

  it("managers see a block alert without amounts", async () => {
    await go("/manager.html", mgr, "manager");
    await sleep(800);
    assert.equal(await shown(BANNER), false);
    adm = (await api("/api/login", "", "POST", { identifier: USER, password: PW })).token;
    pf.wallets[KEY].credits = 0;
    await api("/api/parseflow/summary?refresh=1", adm);
    await go("/manager.html", mgr, "manager");
    await has(MODAL, "admin");
    assert.doesNotMatch(await text(MODAL), /Recharge now/);
    await click(`${MODAL} [data-credit-close]`);
    await has(BANNER, "admin");
  });

  it("no script errors", () => assert.deepEqual(errors, []));
});
