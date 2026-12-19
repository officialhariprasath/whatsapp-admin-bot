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
