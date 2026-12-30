const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ui = require("../public/people-ui");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", "public", f), "utf8");

describe("people routes", () => {
  it("parses and builds agent and manager pages", () => {
    assert.deepEqual(ui.parsePersonPath("/agent/12"), { kind: "agents", id: 12, view: "overview" });
    assert.deepEqual(ui.parsePersonPath("/manager/7/groups/"), { kind: "managers", id: 7, view: "groups" });
    for (const bad of ["/", "/agent/0", "/agent/abc", "/agent/1/x", "/agent.html", "/group/ABC", "/agent/99999999999"]) assert.equal(ui.parsePersonPath(bad), null, bad);
    assert.equal(ui.personPath("agents", 12), "/agent/12");
    assert.equal(ui.personPath("managers", 7, "groups"), "/manager/7/groups");
  });
});

describe("people search", () => {
  const groups = [{ code: "NORTH_1", agent_ids: [1], manager_ids: [2] }, { code: "SOUTH", agent_ids: ["1", 2], manager_ids: [] }];
  const people = [{ id: 1, username: "ravi_k", phone: "9876543210" }, { id: 2, username: "meena", phone: "9123456780" }, { id: 3, username: "", phone: "7000000001" }];
  const map = ui.groupsByPerson(groups, "agents");
  const find = (q, role) => ui.filterPeople(people, q, map, role).map((p) => p.id);
  it("maps groups to people", () => {
    assert.deepEqual(map.get(1), ["NORTH_1", "SOUTH"]);
    assert.deepEqual(ui.groupsByPerson(groups, "managers").get(2), ["NORTH_1"]);
  });
  it("finds by name, number, group and role", () => {
    assert.deepEqual(find(""), [1, 2, 3]);
    assert.deepEqual(find("  "), [1, 2, 3]);
    assert.deepEqual(find("RAVI"), [1]);
    assert.deepEqual(find("ravi k"), [1]);
    assert.deepEqual(find("98765"), [1]);
    assert.deepEqual(find("+91 98765 43210"), [1]);
    assert.deepEqual(find("south"), [1, 2]);
    assert.deepEqual(find("meena south"), [2]);
    assert.deepEqual(find("7000"), [3]);
    assert.deepEqual(find("zzz"), []);
    assert.deepEqual(find("audit", (p) => (p.id === 3 ? "Auditor" : "Manager")), [3]);
  });
  it("shortens long group lists", () => {
    assert.equal(ui.groupsLabel([]), "");
    assert.equal(ui.groupsLabel(["A", "B"]), "A, B");
    assert.equal(ui.groupsLabel(["A", "B", "C", "D", "E"]), "A, B, C +2 more");
  });
});

describe("people pages markup", () => {
  it("mirrors the groups list", () => {
    const html = read("index.html");
    for (const k of ["agents", "managers"]) {
      const tab = html.split(`id="tab-${k}"`)[1].split("</section>")[0];
      for (const s of ['class="search-box"', `id="${k}Search"`, 'class="groups-desktop"', `id="${k}Table"`, `id="${k}Count"`, "entity-card-grid groups-mobile"]) assert.ok(tab.includes(s), s);
      assert.doesNotMatch(tab, /DetailCard/);
    }
    assert.match(html, /id="page-person"/);
    assert.match(read("sw.js"), /people-ui\.js/);
  });
});
