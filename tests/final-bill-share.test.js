// Browser test of the Share button on the final bill, with the system share sheet stubbed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const BROWSER = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = JSON.stringify;
const bill = (groupCode) => ({ groupCode, date: "2026-12-30", slot: "8PM", hasResult: true, result4d: "1950", hasFallbackImage: true,
  report: { rows: Array.from({ length: 16 }, (_, i) => ({ ticket: `T${i}`, rate: 10, qty: 5, tRate: 50, prize: 0, balance: 50 })),
    subTotal: { qty: 80, tRate: 800, prize: 0, balance: 800 } } });

describe("sharing the final bill", { skip: !BROWSER || typeof WebSocket === "undefined" ? "needs Chrome/Edge and Node 22+" : false }, () => {
  let server, base, proc, dir, ws, seq = 0;
  const pending = new Map(), errors = [];
  const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  async function js(expr) {
    const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  }
  async function until(expr) {
    for (let i = 0; i < 100; i++) { try { if (await js(expr)) return; } catch {} await sleep(60); }
    assert.fail(`timed out waiting for ${expr}`);
  }
  const viewport = (width, height) => cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  const S = "#inAppFinalBillShareBtn", D = "#inAppFinalBillPngBtn";
  const shown = (s) => js(`!!document.querySelector(${q(s)})?.getClientRects().length`);
  const click = (s) => js(`document.querySelector(${q(s)}).click()`);

  async function load(mode) {
    await cdp("Page.navigate", { url: `${base}/?mode=${mode}` });
    await until(`window.__ready && location.search === "?mode=${mode}"`);
  }
  const open = (g) => js(`openFinalBillModal(1, { apiFetch: async () => new Response(${q(q(bill(g)))}), onFallbackImage: () => {} })`);

  before(async () => {
    const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body>
      <script>
        const mode = new URLSearchParams(location.search).get("mode");
        window.shared = []; window.downloads = []; window.fail = "";
        const def = (k, v) => Object.defineProperty(navigator, k, { value: v, configurable: true });
        if (mode === "none") { def("share", undefined); def("canShare", undefined); }
        else {
          def("canShare", (d) => mode !== "nofiles" && !!d.files?.length);
          def("share", (d) => {
            shared.push({ keys: Object.keys(d), files: d.files.map((f) => ({ name: f.name, type: f.type, size: f.size, isFile: f instanceof File })) });
            window.lastFile = d.files[0];
            if (fail === "throw") throw new Error("boom");
            if (fail === "hold") return new Promise((r) => { window.release = r; });
            return fail ? Promise.reject(new DOMException("x", fail)) : Promise.resolve();
          });
        }
        HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
      </script><script src="/final-bill.js"></script><script>window.__ready = true</script>`;
    server = http.createServer((req, res) => {
      const p = req.url.split("?")[0];
      if (p === "/") return res.writeHead(200, { "content-type": "text/html" }).end(page);
      if (!["/style.css", "/final-bill.js"].includes(p)) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": p.endsWith(".css") ? "text/css" : "text/javascript" }).end(fs.readFileSync(path.join(__dirname, "..", "public", p)));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-share-"));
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
    await viewport(375, 740);
  });
  after(async () => {
    try { ws?.close(); proc?.kill(); } catch {}
    server?.closeAllConnections(); server?.close();
    await sleep(500);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const ready = () => until(`(b => b && !b.disabled && b.getClientRects().length)(document.querySelector("${S}"))`);
  const note = () => js(`(n => n.getClientRects().length ? n.textContent : "")(document.getElementById("inAppFinalBillShareNote"))`);

  it("hands the bill image to the share sheet within the tap and downloads nothing", async () => {
    await load("ok");
    await open("NORTH");
    await ready();
    assert.equal(await js(`document.querySelector("${S}").click(), shared.length`), 1, "share starts synchronously, as iOS requires");
    const [s] = await js("shared");
    assert.deepEqual(s.keys, ["files"]);
    assert.equal(s.files[0].name, "Final_Bill_NORTH_2026-12-30_8PM.png");
    assert.equal(s.files[0].type, "image/png");
    assert.ok(s.files[0].isFile && s.files[0].size > 1000);
    assert.equal(await js("createImageBitmap(lastFile).then((b) => b.width)"), 1360);
    assert.deepEqual(await js("downloads"), []);
    assert.ok(await js(`document.getElementById("inAppFinalBillModal").classList.contains("show")`));
  });

  it("shares the bill that is open now", async () => {
    await open("SOUTH");
    await open("EAST");
    await ready();
    await sleep(200);
    await click(S);
    assert.equal((await js("shared")).at(-1).files[0].name, "Final_Bill_EAST_2026-12-30_8PM.png");
  });

  it("ignores a cancelled share and a second tap while the sheet is open", async () => {
    await js(`shared.length = 0; fail = "AbortError"`);
    await click(S);
    await sleep(50);
    assert.equal(await note(), "");
    await js(`fail = "hold"`);
    await click(S); await click(S);
    assert.equal((await js("shared")).length, 2);
    await js(`release(); fail = ""`);
    await sleep(50);
  });

  it("explains a failure and leaves download available", async () => {
    for (const f of ["NotAllowedError", "throw"]) {
      await js(`fail = "${f}"`);
      await click(S);
      await sleep(50);
      assert.match(await note(), /download/i);
    }
    assert.deepEqual(await js("downloads"), []);
    await click(D);
    await until("downloads.length === 1");
    assert.deepEqual(await js("downloads"), ["Final_Bill_EAST_2026-12-30_8PM.png"]);
    await js(`fail = ""`);
    await click(S);
    assert.equal(await note(), "");
  });

  it("fits phone and desktop screens", async () => {
    for (const w of [320, 375, 1280]) {
      await viewport(w, 740);
      await sleep(100);
      const out = await js(`[...document.querySelectorAll(".kl-bill-modal-footer button")].filter((b) => { const r = b.getBoundingClientRect(), c = b.closest(".modal-card").getBoundingClientRect(); return r.left < c.left || r.right > c.right + 0.5 || r.bottom > innerHeight; }).map((b) => b.id)`);
      assert.deepEqual(out, [], `${w}px`);
      if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, `share-${w}.png`), Buffer.from((await cdp("Page.captureScreenshot")).data, "base64"));
    }
  });

  it("keeps only download where files cannot be shared", async () => {
    for (const mode of ["none", "nofiles"]) {
      await load(mode);
      await open("NORTH");
      await sleep(300);
      assert.ok(!(await shown(S)), mode);
      assert.ok(await shown(D));
      assert.ok(await js(`document.querySelector("${D}").classList.contains("btn-primary")`));
    }
    assert.deepEqual(errors, []);
  });
});
