const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

describe("message monitor sidebar entry", () => {
  const html = read("public/index.html");

  it("adds an admin-only sidebar link and matching tab", () => {
    assert.match(html, /<a [^>]*class="js-admin-only"[^>]*data-tab="msgmonitor"/);
    assert.match(html, /<section id="tab-msgmonitor" class="tab js-admin-only"/);
    assert.match(read("public/app.js"), /msgmonitor:\s*\{\s*title:\s*"Message Monitor"/);
  });

  it("stays out of the manager and agent portals", () => {
    for (const file of ["public/manager.html", "public/agent.html"]) {
      assert.doesNotMatch(read(file), /msgmonitor/);
    }
  });

  it("does not reuse BillMaster group containers or actions", () => {
    const tab = html.split('id="tab-msgmonitor"')[1].split("</section>")[0];
    assert.doesNotMatch(tab, /groupsTable|groupsCards|openAddGroupModal|dashboardTable/);
  });

  it("keeps connection controls in the top bar and a popup", () => {
    const topbar = html.split('<header class="topbar">')[1].split("</header>")[0];
    assert.match(topbar, /id="monitorTopBtn"/);
    const tab = html.split('id="tab-msgmonitor"')[1].split("</section>")[0];
    assert.doesNotMatch(tab, /monitorConnStatus|monitorQr/);
    const modal = html.split('id="monitorModal"')[1];
    assert.ok(modal, "popup exists");
    assert.match(modal, /id="monitorQr"/);
    assert.match(modal, /id="monitorPhone"/);
    assert.match(modal, /id="monitorCode"/);
  });

  it("keeps Baileys in its own package", () => {
    const app = JSON.parse(read("package.json"));
    const monitor = JSON.parse(read("message-monitor/package.json"));
    assert.equal(app.dependencies.baileys, undefined);
    assert.ok(monitor.dependencies.baileys);
  });
});
