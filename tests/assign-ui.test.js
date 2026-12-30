const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ui = require("../public/assign-ui");
const routes = require("../public/rates-ui");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", "public", f), "utf8");

const people = [
  { id: 1, username: "ravi", phone: "9876543210" },
  { id: 2, username: "Anu_k", phone: "9123456780" },
  { id: 3, username: "agent07", phone: "7000011111" },
  { id: 4, username: null, phone: "6000022222" },
].map((p) => ui.personItem(p));
const find = (q, items = people) => ui.filterAssignItems(items, q).map((i) => i.id);

describe("assignment search", () => {
  it("finds people by name or number", () => {
    assert.deepEqual(find(""), [1, 2, 3, 4]);
    assert.deepEqual(find("   "), [1, 2, 3, 4]);
    assert.deepEqual(find("RAV"), [1]);
    assert.deepEqual(find("anu"), [2]);
    assert.deepEqual(find("4321"), [1]);
    assert.deepEqual(find("98765 43210"), [1]);
    assert.deepEqual(find("+91 98765-43210"), [1]);
    assert.deepEqual(find("09876543210"), [1]);
    assert.deepEqual(find("+91 98765"), [1]);
    assert.deepEqual(find("+9198765"), [1]);
    assert.deepEqual(find("9123"), [2]);
    assert.deepEqual(find("agent07"), [3]);
    assert.deepEqual(find("ravi 987"), [1]);
    assert.deepEqual(find("ravi 555"), []);
    assert.deepEqual(find("2222"), [4]);
    assert.deepEqual(find(".*"), []);
    assert.deepEqual(find("+"), []);
  });
  it("finds groups by name or slot", () => {
    const g = [{ code: "KL_NORTH", times: ["1PM", "8PM"] }, { code: "SOUTH-2", times: ["3PM"] }].map(ui.groupItem);
    assert.deepEqual(find("north", g), ["KL_NORTH"]);
    assert.deepEqual(find("kl north", g), ["KL_NORTH"]);
    assert.deepEqual(find("3pm", g), ["SOUTH-2"]);
    assert.deepEqual(find("2", g), ["SOUTH-2"]);
  });
  it("stays fast with thousands of entries", () => {
    const many = Array.from({ length: 5000 }, (_, i) => ui.personItem({ id: i + 1, username: `user${i}`, phone: String(9000000000 + i) }));
    const t = Date.now();
    assert.equal(find("user4999", many).length, 1);
    assert.ok(Date.now() - t < 500);
  });
});

describe("assignment selection", () => {
  it("reports only what changed", () => {
    const s = ui.createSelection([1, 2]);
    s.toggle(3); s.toggle(1); s.toggle(4); s.toggle(4); s.toggle(2); s.toggle(2);
    assert.deepEqual(s.diff(), { add: [3], remove: [1] });
    assert.deepEqual(s.values().sort(), [2, 3]);
    assert.equal(s.changes(), 2);
  });
  it("bulk select and clear keep hidden selections", () => {
    const s = ui.createSelection(["A"]);
    s.set(["B", "C"], true);
    s.set(["C"], false);
    assert.deepEqual(s.values(), ["A", "B"]);
    s.set(s.values(), false);
    assert.deepEqual(s.diff(), { add: [], remove: ["A"] });
  });
  it("keeps selected ids that are missing from the list", () => {
    assert.deepEqual(ui.createSelection([99]).values(), [99]);
  });
});

describe("assignment rendering", () => {
  it("shows name and number and escapes markup", () => {
    const h = ui.assignRowHtml(people[0], true);
    assert.match(h, /ravi/); assert.match(h, /9876543210/); assert.match(h, /checked/);
    const x = ui.assignRowHtml(ui.personItem({ id: 5, username: "<img src=x>", phone: '"><b>' }, "<i>"), false);
    assert.doesNotMatch(x, /<img|<b>|<i>"/);
    assert.doesNotMatch(x, / checked/);
    assert.match(ui.assignRowHtml(ui.personItem({ id: 6, username: "m", phone: "1" }, "Auditor"), false), /Auditor/);
  });
  it("is wired into the group, agent and manager screens", () => {
    assert.deepEqual(routes.parseGroupPath("/group/abc/members"), { code: "ABC", view: "members" });
    assert.equal(routes.groupPath("ABC", "members"), "/group/ABC/members");
    for (const f of ["index.html", "manager.html"]) {
      assert.match(read(f), /src="\/assign-ui\.js"/);
      assert.match(read(f), /data-group-view="members"/);
      assert.match(read(f), /id="groupPageMembers"/);
    }
    assert.match(read("sw.js"), /assign-ui\.js/);
    assert.match(read("people-ui.js"), /editMemberGroups\('\$\{kind\}'/);
    assert.match(read("app.js"), /function editMemberGroups\(kind, id\)/);
  });
});
