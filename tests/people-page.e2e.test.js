// End-to-end browser test of the agents and managers lists and pages.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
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
window.prompt = () => "new-pass-9";
window.open = (u) => { __t.opened.push(u); return null; };
`;

describe("agent and manager pages end to end", { skip: !BROWSER || typeof WebSocket === "undefined" ? "needs Chrome/Edge and Node 22+" : false }, () => {
  const stamp = Date.now(), sfx = String(stamp).slice(-5);
  const G = `PN_${sfx}`, G2 = `PS_${sfx}`, G3 = `PE_${sfx}`, M = [];
  let orgId, adm, mgr, A, proc, dir, ws, seq = 0;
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
  const P = "#assignPicker";
  const search = async (v, root = P) => { await until(`!!__t.vis(${q(root + " [data-assign-search]")})`); return js(`__t.fill(${q(root + " [data-assign-search]")}, ${q(v)})`); };
  const rows = (root = P) => js(`[...document.querySelectorAll(${q(root + " .assign-row")})].map((r) => r.innerText.replace(/\\s+/g, " ").trim())`);
  const tick = (v, root = P) => click(`${root} input[value="${v}"]`);
  const key = (k, s = P + " [data-assign-search]") => js(`document.querySelector(${q(s)}).dispatchEvent(new KeyboardEvent("keydown", { key: ${q(k)}, bubbles: true, cancelable: true }))`);
  const save = async () => { await click("[data-assign-save]"); await until(`!document.getElementById("assignModal")`); };
  const group = async (c = G) => (await api("/api/groups", adm)).find((g) => g.code === c);
  const box = (k) => `[data-members="${k}"]`;
  const AG = box("agents"), MG = box("managers");
  const waitList = (k, n) => until(`__t.text('${box(k)} .assign-total') === "${n}"`);
  const saveIn = async (b) => { await click(`${b} [data-members-save]`); await until(`__t.text('${b} .assign-count') === "No changes"`); };
  const checked = (v, b) => js(`document.querySelector('${b} input[value="${v}"]').checked`);
  // Types through the browser's own input pipeline, as a person would.
  const typeIn = async (b, v) => { await js(`(i => { i.focus(); i.select(); })(document.querySelector('${b} [data-assign-search]'))`); await cdp("Input.insertText", { text: v }); };
  const shot = async (n) => { if (process.env.SHOT_DIR) { await sleep(500); fs.writeFileSync(path.join(process.env.SHOT_DIR, n + ".png"), Buffer.from((await cdp("Page.captureScreenshot")).data, "base64")); } };

  before(async () => {
    await db.initTables();
    const hash = hashPassword("assign-pass-1");
    orgId = (await db.createOrganization({ name: `PP_${stamp}`, slug: `pp-${stamp}` })).id;
    await db.createTenantAdmin(orgId, `ppadm_${sfx}`, "", hash);
    const login = async (identifier) => (await api("/api/login", "", "POST", { identifier, password: "assign-pass-1" })).token;
    adm = await login(`ppadm_${sfx}`);
    const { rows: made } = await db.pool.query(`INSERT INTO agents (phone, password_hash, username, org_id)
      SELECT '8${sfx}' || lpad(i::text, 4, '0'), $1, 'pp${sfx}_' || i, $2 FROM generate_series(1, 60) i RETURNING id, phone, username`, [hash, orgId]);
    A = made;
    for (const i of [1, 2]) M.push(await db.createManager(`5${sfx}000${i}`, hash, `pm${sfx}_${i}`, orgId));
    mgr = await login(M[0].username);
    await db.addGroup(G, ["1PM"], [A[0].id], [M[0].id], orgId);
    await db.addGroup(G2, ["8PM"], [], [], orgId);
    await db.addGroup(G3, ["3PM"], [], [], orgId);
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
    if (orgId) await db.deleteOrganization(orgId);
    await db.pool.end();
  });

  const count = (s) => js(`[...document.querySelectorAll(${q(s)})].filter((e) => e.getClientRects().length).length`);
  const find = async (k, v) => { await until(`!!__t.vis("#${k}Search")`); await js(`(i => { i.value = ""; i.dispatchEvent(new Event("input")); i.focus(); })(document.getElementById("${k}Search"))`); if (v) await cdp("Input.insertText", { text: v }); };
  const title = (t) => until(`__t.text("#groupSlotPageTitle") === ${q(t)}`);
  const BACK = '.topbar button[onclick="closeGroupSlotsPage()"]';
  const fits = () => js("document.documentElement.scrollWidth <= innerWidth + 1");
  const B = box("groups");

  it("shows an empty state, then a table of agents", async () => {
    await go("/", adm, "admin");
    await nav("agents");
    await until(`document.querySelectorAll("#agentsTable tr.person-row").length === 60`);
    assert.equal(await text("#agentsCount"), "60");
    assert.ok(!(await shown("#agentsCards")));
    const t = await text(`#agentsTable [data-agent-id="${A[0].id}"]`);
    for (const s of [A[0].username, A[0].phone, G]) assert.ok(t.includes(s), s);
    assert.match(await text(`#agentsTable [data-agent-id="${A[1].id}"]`), /None/);
    await shot("pp-list");
    await js("window.__keep = agentsData; agentsData = []; renderPeople('agents')");
    assert.match(await text("#agentsTable"), /No agents yet/);
    await js("agentsData = __keep; renderPeople('agents')");
  });

  it("searches agents by name, number and group", async () => {
    await find("agents", A[45].phone);
    assert.equal(await count("#agentsTable tr.person-row"), 1);
    await find("agents", `+91 ${A[45].phone.slice(0, 5)} ${A[45].phone.slice(5)}`);
    assert.equal(await count("#agentsTable tr.person-row"), 1);
    await find("agents", A[45].username.toUpperCase());
    assert.equal(await count("#agentsTable tr.person-row"), 1);
    await find("agents", G.toLowerCase());
    assert.equal(await count("#agentsTable tr.person-row"), 1);
    await find("agents", "zzzz");
    assert.match(await text("#agentsTable"), /No agents match/);
    await find("agents", A[45].phone);
    await js("refreshVisibleView()");
    assert.equal(await count("#agentsTable tr.person-row"), 1, "refresh keeps the search");
  });

  it("clicking anywhere on a row opens the agent's page and Back returns to the list", async () => {
    await click(`#agentsTable [data-agent-id="${A[45].id}"] td:nth-child(2)`);
    await at(`/agent/${A[45].id}`);
    await title(A[45].username);
    assert.ok(!(await shown("#agentsTable")));
    await until(`!!__t.vis("#personBody")`);
    assert.ok((await text("#personMeta")).includes(A[45].phone));
    assert.equal(await count("#personStats .stat-card"), 4);
    assert.equal(await js(`document.querySelector(${q(BACK)}).getAttribute("aria-label")`), "Back to agents");
    await click(BACK);
    await at("/");
    await until(`!!__t.vis("#agentsTable")`);
    assert.equal(await text("#pageTitle"), "Agents");
    assert.equal(await count("#agentsTable tr.person-row"), 1);
    await js("history.forward()");
    await title(A[45].username);
    await js("history.back()");
    await until(`!!__t.vis("#agentsTable")`);
    await find("agents", "");
  });

  it("changes the day and opens an assigned group, then comes back", async () => {
    await click(`#agentsTable [data-agent-id="${A[0].id}"] .btn-link`);
    await until(`!!__t.vis("#personGroupTable tr.person-row")`);
    await shot("pp-page");
    await js(`window.__urls = []; window.__f = window.fetch; window.fetch = (u, o) => { __urls.push(String(u)); return __f(u, o); }; true`);
    await click('[data-day-step="-1"]');
    const d = await js(`document.getElementById("groupSlotPageDate").value`);
    await until(`__urls.some((u) => u.includes("/api/agents/${A[0].id}?date=${d}"))`);
    await click("#personGroupTable tr.person-row td:nth-child(3)");
    await at(`/group/${G}`);
    await title(G);
    await until(`!!__t.vis("#groupSlotCards .slot-card")`);
    assert.equal(await js(`document.getElementById("groupSlotPageDate").value`), d, "the group opens on the same day");
    assert.ok(!(await shown("#page-person")));
    assert.equal(await js(`document.querySelector(${q(BACK)}).getAttribute("aria-label")`), "Back to groups");
    await click(BACK);
    await at(`/agent/${A[0].id}`);
    await title(A[0].username);
    assert.ok(!(await shown("#page-group-slots")));
    assert.equal(await js(`document.getElementById("groupSlotPageDate").value`), d);
    await click('[data-day-step="0"]');
  });

  it("finds and assigns groups on the page, protecting unsaved changes", async () => {
    await go(`/agent/${A[5].id}/groups`);
    await waitList("groups", 0);
    assert.ok(!(await shown("#groupSlotPageDate")));
    await typeIn(B, G2.toLowerCase());
    assert.equal((await rows(B)).length, 1);
    await tick(G2, B);
    await answer(false); await click('[data-person-view="overview"]');
    await answer(false); await click(BACK);
    await answer(false); await nav("groups");
    await at(`/agent/${A[5].id}/groups`);
    assert.ok(await checked(G2, B));
    await js("refreshVisibleView()");
    assert.ok(await checked(G2, B));
    await shot("pp-groups");
    await saveIn(B);
    await waitList("groups", 1);
    assert.deepEqual((await db.getGroupsForAgent(A[5].id)).map((g) => g.code), [G2]);
    await db.pool.query("INSERT INTO group_agents VALUES ($1, $2)", [G3, A[5].id]);
    await js("refreshVisibleView()");
    await waitList("groups", 2);
    await click('[data-person-view="overview"]');
    await until(`document.querySelectorAll("#personGroupTable tr.person-row").length === 2`);
    await click(BACK);
    await at("/");
    await until(`(__t.text('#agentsTable [data-agent-id="${A[5].id}"]') || "").includes(${q(G3)})`);
  });

  it("handles failed loads and unknown people", async () => {
    await js(`window.__f = window.fetch; window.fetch = async (u, o) => String(u).startsWith("/api/agents/${A[3].id}") ? new Response("{}", { status: 500 }) : __f(u, o); true`);
    await click(`#agentsTable [data-agent-id="${A[3].id}"] .btn-link`);
    await until(`!!__t.vis("#personError")`);
    assert.ok(!(await shown("#personBody")), "no stale details from another person");
    await js("window.fetch = __f; true");
    await click("#personError button");
    await until(`(__t.text("#personMeta") || "").includes(${q(A[3].phone)})`);
    await go("/agent/2000000000");
    await at("/");
    await until(`!!__t.vis("#agentsTable")`);
  });

  it("creates, resets the password of and deletes an agent", async () => {
    await click('#tab-agents [onclick="openCreateAgentModal()"]');
    await js(`__t.fill("#newAgentUsername", "fresh${sfx}"); __t.fill("#newAgentPhone", "98765${sfx}"); __t.fill("#newAgentPassword", "pass-1234")`);
    await js("createAgent()");
    await title(`fresh${sfx}`);
    await click("#personReset");
    await until(`/password reset/.test(document.getElementById("toast").textContent)`);
    await answer(false); await click("#personDelete");
    assert.ok(await shown("#page-person"));
    await click("#personDelete");
    await at("/");
    await until(`document.querySelectorAll("#agentsTable tr.person-row").length === 60`);
  });

  it("managers: list, search by role, page and role change", async () => {
    const { role } = await api("/api/roles", adm, "POST", { name: "Auditor" });
    await api(`/api/managers/${M[1].id}/role`, adm, "PUT", { roleId: role.id });
    await nav("managers");
    await until(`(__t.text("#managersTable") || "").includes("Auditor")`);
    await find("managers", "audit");
    assert.equal(await count("#managersTable tr.person-row"), 1);
    await find("managers", "");
    await shot("pp-managers");
    await click(`#managersTable [data-manager-id="${M[0].id}"] td:nth-child(2)`);
    await at(`/manager/${M[0].id}`);
    await until(`!!__t.vis("#managerRoleSelect")`);
    await js(`(s => { s.value = "${role.id}"; s.dispatchEvent(new Event("change")); })(document.getElementById("managerRoleSelect"))`);
    await until(`/Auditor/.test(__t.text("#groupPageSummary")) && !document.getElementById("managerRoleSelect").disabled`);
    await shot("pp-manager");
    await js(`window.__f = window.fetch; window.fetch = async () => { throw new TypeError("offline"); }; true`);
    await js(`(s => { s.value = ""; return changeManagerRole(${M[0].id}, s); })(document.getElementById("managerRoleSelect"))`);
    assert.deepEqual(await js(`(s => [s.value, s.disabled])(document.getElementById("managerRoleSelect"))`), [String(role.id), false]);
    await js("window.fetch = __f; true");
    await nav("dashboard");
    await at("/");
    assert.ok(!(await shown("#page-person")) && (await shown("#tab-dashboard")));
  });

  it("uses cards on mobile and fits the screen", async () => {
    await viewport(375, 740);
    await go("/");
    await nav("agents");
    await until(`!!__t.vis("#agentsCards article")`);
    assert.ok(!(await shown("#agentsTable")) && (await fits()));
    await shot("pp-m-list");
    await find("agents", A[0].phone);
    assert.equal(await count("#agentsCards article"), 1);
    await js(`__t.vis("#agentsCards article").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
    await until(`!!__t.vis("#personGroupCards article")`);
    assert.ok(await fits());
    await shot("pp-m-page");
    await click('[data-person-view="groups"]');
    await waitList("groups", 1);
    assert.ok(await fits());
    await go(`/manager/${M[0].id}`);
    await until(`!!__t.vis("#managerRoleSelect")`);
    assert.ok(await fits());
    await shot("pp-m-manager");
    await click(BACK);
    await until(`!!__t.vis("#managersCards article")`);
    await shot("pp-m-managers");
    await viewport(1440, 900);
  });

  it("raised no script errors", () => assert.deepEqual(errors, []));
});
