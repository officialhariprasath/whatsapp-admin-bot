const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PUBLIC = path.join(__dirname, "..", "public");
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), "utf8");

describe("session mix chart removed", () => {
  for (const file of ["index.html", "manager.html", "agent.html", "app.js", "manager.js", "agent.js"]) {
    it(`${file} has no session mix chart`, () => {
      const src = read(file);
      assert.doesNotMatch(src, /session mix/i);
      assert.doesNotMatch(src, /chartStatusMix/);
    });
  }

  it("admin and manager dashboards show slot progress instead", () => {
    for (const file of ["index.html", "manager.html"]) {
      const html = read(file);
      assert.match(html, /id="slotProgress"/);
      assert.match(html, /<script src="\/slot-progress\.js"><\/script>/);
    }
  });
});

describe("add group is a popup dialog on every screen size", () => {
  const html = read("index.html");
  const groupsTab = html.split('id="tab-groups"')[1].split("</section>")[0];

  it("groups tab has no inline add-group form", () => {
    assert.doesNotMatch(groupsTab, /addGroupInlineSlot|Add New Group/);
    assert.doesNotMatch(groupsTab, /id="groupCode"/);
  });

  it("toolbar Add group button opens the modal and is not mobile-only", () => {
    const btn = groupsTab.match(/<button[^>]*onclick="openAddGroupModal\(\)"[^>]*>/);
    assert.ok(btn, "toolbar should have an Add group button");
    assert.doesNotMatch(btn[0], /groups-mobile-only/);
  });

  it("the form lives inside the add group modal", () => {
    const modal = html.split('id="addGroupModal"')[1].split("<!-- Create Agent Modal -->")[0];
    assert.match(modal, /id="groupCode"/);
    assert.match(modal, /id="addGroupTimeCheckboxes"/);
  });

  it("openAddGroupModal always opens the dialog", () => {
    const js = read("app.js");
    const fn = js.match(/function openAddGroupModal\(\)[\s\S]*?\n}\n/)[0];
    assert.doesNotMatch(fn, /isGroupsDesktop/);
    assert.match(fn, /classList\.add\("show"\)/);
    assert.doesNotMatch(js, /placeAddGroupForm/);
  });
});

describe("in-app billing portal wiring & role separation", () => {
  it("admin portal loads parseflow-ui.js, shows a credits card and a ParseFlow plans section", () => {
    const html = read("index.html");
    assert.match(html, /<script src="\/parseflow-ui\.js"><\/script>\s*<script src="\/app\.js">/);
    assert.match(html, /id="statCredits"/);
    assert.match(html, /id="parseflowBody"/);
    assert.match(read("sw.js"), /"\/parseflow-ui\.js"/);
  });

  it("loads final-bill.js and validation-modal.js across Admin, Manager, and Agent portals and precaches in sw.js v23", () => {
    for (const file of ["index.html", "manager.html", "agent.html"]) {
      const html = read(file);
      assert.match(html, /<script src="\/final-bill\.js"><\/script>/);
      assert.match(html, /<script src="\/validation-modal\.js"><\/script>/);
    }
    const sw = read("sw.js");
    assert.match(sw, /billmaster-v35/);
    assert.match(sw, /"\/final-bill\.js"/);
    assert.match(sw, /"\/validation-modal\.js"/);
  });

  it("exposes KL Report tab and Rate Settings strictly in Admin portal, never in Manager or Agent portals", () => {
    const adminHtml = read("index.html");
    assert.match(adminHtml, /data-tab="klreport"/);
    assert.match(adminHtml, /id="tab-klreport"/);
    assert.match(adminHtml, /data-settings-panel="rates"/);

    const mgrHtml = read("manager.html");
    assert.doesNotMatch(mgrHtml, /klreport/i);

    const agtHtml = read("agent.html");
    assert.doesNotMatch(agtHtml, /klreport/i);

    // Non-negotiable: /login.html never mentions superadmin
    const loginHtml = read("login.html");
    assert.doesNotMatch(loginHtml, /superadmin/i);
  });

  it("wires Slot Results bar in Admin & Manager and Final Bill actions in Agent portal", () => {
    for (const file of ["index.html", "manager.html"]) {
      const html = read(file);
      assert.match(html, /id="dashboardSlotResultsBar"/);
      assert.match(html, /id="groupSlotsResultsBar"/);
    }
    const agentJs = read("agent.js");
    assert.match(agentJs, /renderSessionBillingActionsHtml/);
    assert.match(agentJs, /bindBillingActionDelegation/);
  });
});
