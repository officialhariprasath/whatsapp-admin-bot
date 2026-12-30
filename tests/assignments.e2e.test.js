// End-to-end browser test of assignment pickers, driving headless Chrome/Edge over CDP.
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
window.open = (u) => { __t.opened.push(u); return null; };
`;

describe("assignments end to end", { skip: !BROWSER || typeof WebSocket === "undefined" ? "needs Chrome/Edge and Node 22+" : false }, () => {
  const stamp = Date.now(), sfx = String(stamp).slice(-5);
  const G = `NORTH_${sfx}`, G2 = `SOUTH_${sfx}`, G3 = `EAST_${sfx}`, M = [];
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
    orgId = (await db.createOrganization({ name: `AE_${stamp}`, slug: `ae-${stamp}` })).id;
    await db.createTenantAdmin(orgId, `aeadm_${sfx}`, "", hash);
    const login = async (identifier) => (await api("/api/login", "", "POST", { identifier, password: "assign-pass-1" })).token;
    adm = await login(`aeadm_${sfx}`);
    const { rows: made } = await db.pool.query(`INSERT INTO agents (phone, password_hash, username, org_id)
      SELECT '7${sfx}' || lpad(i::text, 4, '0'), $1, 'ae${sfx}_' || i, $2 FROM generate_series(1, 130) i RETURNING id, phone, username`, [hash, orgId]);
    A = made;
    for (const i of [1, 2]) M.push(await db.createManager(`6${sfx}000${i}`, hash, `am${sfx}_${i}`, orgId));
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

  it("lists members with name and number on the group page", async () => {
    await go(`/group/${G}`, adm, "admin");
    await click('[data-group-view="members"]');
    await at(`/group/${G}/members`);
    await waitList("agents", 1);
    const t = await text('[data-members="agents"]');
    assert.ok(t.includes(A[0].username) && t.includes(A[0].phone));
    assert.ok((await text('[data-members="managers"]')).includes(M[0].phone));
    assert.ok(!(await shown("#groupSlotPageDate")) && !(await shown("#groupPageSlots")));
  });

  it("finds people who are not in the group yet, even when the group is empty", async () => {
    await go(`/group/${G2}/members`);
    await waitList("agents", 0);
    await typeIn(AG, A[30].username.toUpperCase() + "");
    assert.ok((await rows(AG)).some((r) => r.includes(A[30].phone)));
    await typeIn(AG, A[30].phone);
    assert.equal((await rows(AG)).length, 1);
    await tick(A[30].id, AG);
    await typeIn(MG, M[1].phone);
    await tick(M[1].id, MG);
    await saveIn(AG);
    await waitList("agents", 1);
    assert.equal(await text(MG + " .assign-count"), "1 to add", "saving one list keeps edits in the other");
    await saveIn(MG);
    await waitList("managers", 1);
    const g = await group(G2);
    assert.deepEqual([g.agent_ids, g.manager_ids], [[A[30].id], [M[1].id]]);
    await tick(A[30].id, AG); await saveIn(AG);
    await tick(M[1].id, MG); await saveIn(MG);
    await waitList("managers", 0);
    await go(`/group/${G}/members`);
    await waitList("agents", 1);
  });

  it("searches many agents by name or number and adds several", async () => {
    assert.equal((await rows(AG)).length, 100);
    assert.ok((await rows(AG))[0].includes(A[0].phone), "assigned people come first");
    assert.ok(await js(`document.querySelector('${AG} [data-members-save]').disabled`));
    await click(AG + " [data-assign-more]");
    assert.equal((await rows(AG)).length, 130);
    await typeIn(AG, A[120].phone);
    assert.equal((await rows(AG)).length, 1);
    assert.ok((await rows(AG))[0].includes(A[120].username));
    await tick(A[120].id, AG);
    await typeIn(AG, `+91 ${A[7].phone.slice(0, 5)} ${A[7].phone.slice(5)}`);
    await key("Enter", AG + " [data-assign-search]");
    await typeIn(AG, "zzzz");
    assert.match(await text(AG + " .assign-empty"), /No agents match/);
    await key("Escape", AG + " [data-assign-search]");
    assert.equal(await js(`document.querySelector('${AG} [data-assign-search]').value`), "");
    await click(AG + ' [data-assign-filter="sel"]');
    assert.equal((await rows(AG)).length, 3);
    assert.equal(await text(AG + " .assign-count"), "2 to add");
    await shot("as-picker");
    await db.pool.query("INSERT INTO group_agents VALUES ($1, $2)", [G, A[50].id]);
    await js("refreshVisibleView()");
    assert.equal(await text(AG + " .assign-count"), "2 to add", "live refresh keeps edits");
    await saveIn(AG);
    await waitList("agents", 4);
    assert.equal(await js(`document.querySelector('${AG} [data-assign-filter="all"]').getAttribute("aria-pressed")`), "true", "saving returns to the full list");
    assert.deepEqual((await group()).agent_ids, [A[0], A[7], A[50], A[120]].map((x) => x.id));
    await shot("as-members");
  });

  it("finds and removes assigned members", async () => {
    await click(AG + ' [data-assign-filter="sel"]');
    await typeIn(AG, A[60].phone);
    assert.ok(!(await checked(A[60].id, AG)), "search finds outsiders even from the Selected filter");
    await typeIn(AG, A[50].phone);
    assert.ok(await checked(A[50].id, AG));
    await tick(A[50].id, AG);
    assert.equal(await text(AG + " .assign-count"), "1 to remove");
    await saveIn(AG);
    await waitList("agents", 3);
    assert.ok(!(await group()).agent_ids.includes(A[50].id));
  });

  it("live refresh keeps the search and picks up outside changes", async () => {
    await typeIn(AG, A[60].phone);
    await db.pool.query("INSERT INTO group_agents VALUES ($1, $2)", [G, A[60].id]);
    await js("refreshVisibleView()");
    await waitList("agents", 4);
    assert.equal(await js(`document.activeElement.value`), A[60].phone);
    assert.ok(await checked(A[60].id, AG));
    await db.pool.query("DELETE FROM group_agents WHERE group_code = $1 AND agent_id = $2", [G, A[60].id]);
    await js("refreshVisibleView()");
    await waitList("agents", 3);
    await tick(A[60].id, AG);
    await db.pool.query("INSERT INTO group_agents VALUES ($1, $2)", [G, A[61].id]);
    await js("refreshVisibleView()");
    await tick(A[60].id, AG);
    await waitList("agents", 4);
    await db.pool.query("DELETE FROM group_agents WHERE group_code = $1 AND agent_id = $2", [G, A[61].id]);
    await js("refreshVisibleView()");
    await waitList("agents", 3);
    await search("", AG);
  });

  it("unsaved changes are protected and can be cancelled; managers can be added", async () => {
    await tick(M[1].id, MG);
    await answer(false); await click('[data-group-view="slots"]');
    await answer(false); await js(`history.replaceState(history.state, "", "/"); onPopState()`);
    await at(`/group/${G}/members`);
    assert.ok(await checked(M[1].id, MG));
    await answer(false); await js(`document.querySelector('[onclick*="logout()"]').click()`);
    assert.ok(await js(`!!localStorage.getItem("authToken") && !__t.answers.length`));
    await answer(false); await click("#groupPageEdit");
    assert.ok(!(await shown("#editModal")) && await checked(M[1].id, MG));
    await click(MG + " [data-members-cancel]");
    assert.ok(!(await checked(M[1].id, MG)));
    assert.deepEqual((await group()).manager_ids, [M[0].id]);
    await tick(M[1].id, MG);
    await saveIn(MG);
    await waitList("managers", 2);
  });

  it("a failed save keeps the selection", async () => {
    await typeIn(AG, A[1].phone);
    await tick(A[1].id, AG);
    await db.deleteAgent(A[1].id);
    await click(AG + " [data-members-save]");
    await until(`/not found/.test(__t.text('${AG} .assign-error') || "")`);
    assert.ok(await checked(A[1].id, AG));
    await click(AG + " [data-members-cancel]");
    await until(`/All \\(129\\)/.test(__t.text('${AG}'))`);
  });

  it("a failed refresh keeps the list and says so", async () => {
    await js(`window.__f = window.fetch; window.fetch = async (u, o) => String(u) === "/api/agents" ? new Response("{}", { status: 500 }) : __f(u, o); true`);
    await js("refreshVisibleView()");
    assert.ok(await shown("[data-members-stale]"));
    await waitList("agents", 3);
    await js("window.fetch = __f; true");
    await click("[data-members-stale] [data-members-retry]");
    await until(`!__t.vis("[data-members-stale]")`);
  });

  it("the edit group dialog uses the same search and keeps hidden selections", async () => {
    await click("#groupPageEdit");
    const E = "#editGroupAgentCheckboxes";
    await until(`!!__t.vis("${E} [data-assign-search]")`);
    await search(A[125].phone, E);
    await tick(A[125].id, E);
    await shot("as-edit");
    await click('#editModal button[onclick="saveEditGroup()"]');
    await waitList("agents", 4);
    assert.deepEqual((await group()).agent_ids, [A[0], A[7], A[120], A[125]].map((x) => x.id));
    assert.equal((await group()).manager_ids.length, 2);
  });

  it("deep link and mobile layout work", async () => {
    await viewport(375, 740);
    await go(`/group/${G}/members`);
    await waitList("agents", 4);
    assert.ok(await js("document.documentElement.scrollWidth <= innerWidth + 1"));
    assert.ok(await js(`(t => t.scrollWidth <= t.clientWidth + 1)(document.getElementById("groupPageTabs"))`), "all tabs fit on mobile");
    await shot("as-mobile");
    await typeIn(AG, A[40].phone);
    assert.equal((await rows(AG)).length, 1);
    await viewport(1440, 900);
  });

  it("leaving with unsaved changes asks once", async () => {
    await go("/");
    await js(`openGroupSlotDetail("${G}", "members")`);
    await waitList("agents", 4);
    await tick(A[7].id, AG);
    await js("__t.asked.length = 0");
    await click('[aria-label="Back to groups"]');
    await until(`document.getElementById("page-group-slots").hidden`);
    assert.equal(await js("__t.asked.length"), 1);
    assert.ok((await group()).agent_ids.includes(A[7].id));
  });

  it("edits an agent's groups from the Agents page", async () => {
    const B = box("groups");
    await nav("agents");
    await click(`[data-agent-id="${A[0].id}"] [aria-label^="Edit groups"]`);
    await search("south");
    assert.equal((await rows()).length, 1);
    await tick(G2);
    await search("3pm");
    await click("[data-assign-bulk]");
    await search("");
    await tick(G);
    await save();
    assert.deepEqual((await db.getGroupsForAgent(A[0].id)).map((g) => g.code).sort(), [G2, G3].sort());
    assert.ok(await js(`document.getElementById("page-person").hidden`), "the button does not also open details");
    await click(`[data-agent-id="${A[0].id}"] [aria-label^="Edit groups"]`);
    await tick(G2);
    await answer(false); await click(".modal-footer [data-assign-close]");
    assert.ok(await shown("#assignModal"));
    await js(`document.activeElement.blur(); document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await until(`!document.getElementById("assignModal")`);
    await click(`[data-agent-id="${A[0].id}"] .btn-link`);
    await until(`document.querySelectorAll("#personGroupTable td strong").length === 2`);
    await click("#personEditGroups");
    await waitList("groups", 2);
    await click(B + ' [data-assign-filter="sel"]');
    await click(B + " [data-assign-bulk]");
    await saveIn(B);
    await click('[data-person-view="overview"]');
    await until(`/No groups assigned/.test(__t.text("#personGroupTable"))`);
  });

  it("edits a manager's groups from the Managers page", async () => {
    const B = box("groups");
    await nav("managers");
    await click(`[data-manager-id="${M[1].id}"] [aria-label^="Edit groups"]`);
    await tick(G3);
    await save();
    assert.deepEqual((await db.getGroupsForManager(M[1].id)).map((g) => g.code).sort(), [G, G3].sort());
    await click(`[data-manager-id="${M[1].id}"] .btn-link`);
    await until(`document.querySelectorAll("#personGroupTable td strong").length === 2`);
    await click("#personEditGroups");
    await tick(G3, B);
    await saveIn(B);
    await click('[data-person-view="overview"]');
    await until(`document.querySelectorAll("#personGroupTable td strong").length === 1`);
  });

  it("the groups list and add dialog reflect assignments", async () => {
    await nav("groups");
    await until(`__t.text("#groupsTable").includes(${q(A[7].username)})`);
    await js("openAddGroupModal()");
    await js(`__t.fill("#groupCode", "NEW_${sfx}"); document.querySelector('#addGroupTimeCheckboxes input').checked = true`);
    await search(A[9].phone, "#addGroupAgentCheckboxes");
    await tick(A[9].id, "#addGroupAgentCheckboxes");
    await search("nothing", "#addGroupAgentCheckboxes");
    await tick(M[1].id, "#addGroupManagerCheckboxes");
    await click('#addGroupModal button[onclick="addGroup()"]');
    await until(`!document.getElementById("addGroupModal").classList.contains("show")`);
    const g = await group(`NEW_${sfx}`);
    assert.deepEqual([g.agent_ids, g.manager_ids], [[A[9].id], [M[1].id]]);
  });

  it("managers can assign only agents, and only with permission", async () => {
    await go("/manager.html", mgr, "manager");
    await nav("groups");
    await click(`#managerGroupsTable [data-mgr-open="${G}"]`);
    await until(`!!__t.vis("#groupSlotCards .slot-card")`);
    assert.ok(!(await shown('[data-group-view="members"]')));
    await api("/api/settings/permissions", adm, "POST", { permissions: { manager: { edit_groups: true } } });
    await js("refreshVisibleView()");
    assert.ok(!(await shown('[data-group-view="rates"]')));
    await click('[data-group-view="members"]');
    await waitList("agents", 3);
    assert.ok(!(await shown('[data-members="managers"]')));
    await typeIn(AG, A[20].phone);
    await tick(A[20].id, AG);
    await saveIn(AG);
    await waitList("agents", 4);
    await click("#groupPageEdit");
    await search(A[20].phone, "#editGroupAgentCheckboxes");
    await tick(A[20].id, "#editGroupAgentCheckboxes");
    await click('button[onclick="saveManagerEditGroup()"]');
    await waitList("agents", 3);
    await typeIn(AG, A[7].phone);
    await tick(A[7].id, AG);
    await api("/api/settings/permissions", adm, "POST", { permissions: { manager: { edit_groups: false } } });
    await js("refreshVisibleView()");
    assert.ok((await shown("#groupPageSlots")) && !(await shown("#groupPageMembers")));
    await js("__t.asked.length = 0");
    assert.ok(await js("confirmLeaveAssignDialog() && !__t.asked.length"));
  });

  it("raised no script errors", () => assert.deepEqual(errors, []));
});
