const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const p = require("../permissions");

describe("edit_group_rates permission", () => {
  it("exists, is off for managers and agents, and can be granted to both", () => {
    assert.ok(p.PERMISSION_KEYS.includes("edit_group_rates"));
    const d = p.defaultRolePermissions();
    assert.equal(d.manager.edit_group_rates, false);
    assert.equal(d.agent.edit_group_rates, false);
    assert.ok(p.validatePermissionPatch({ manager: { edit_group_rates: true }, agent: { edit_group_rates: true } }).patch);
  });
});

describe("custom role names", () => {
  it("trims and collapses spaces; accepts other scripts", () => {
    assert.equal(p.validateRoleName("  Super   Manager ").name, "Super Manager");
    assert.equal(p.validateRoleName("Auditor-2 (Night)").name, "Auditor-2 (Night)");
    assert.equal(p.validateRoleName("மேலாளர்").name, "மேலாளர்");
  });
  it("rejects bad input", () => {
    for (const v of [undefined, null, 5, {}, [], "", " ", "a", "x".repeat(41), "<script>", "a<b", 'a"b', "---", "a\u0000b"]) {
      assert.ok(p.validateRoleName(v).error, JSON.stringify(v));
    }
  });
  it("rejects built-in names in any spelling", () => {
    for (const v of ["admin", "ADMIN", "Admins", "manager", "Managers", "agent", "Agents", "Super Admin", "superadmin", "super-admin", "Administrator"]) {
      assert.ok(p.validateRoleName(v).error, v);
    }
  });
});

describe("custom role permissions", () => {
  it("missing or junk values mean denied", () => {
    for (const v of [null, "x", [], { validate: "true" }]) {
      const r = p.resolveCustomRolePermissions(v);
      assert.deepEqual(Object.keys(r), p.PERMISSION_KEYS);
      assert.ok(Object.values(r).every((b) => b === false));
    }
    assert.equal(p.resolveCustomRolePermissions({ edit_groups: true, nope: true }).edit_groups, true);
    assert.equal("nope" in p.resolveCustomRolePermissions({ nope: true }), false);
  });
  it("validates patches", () => {
    assert.deepEqual(p.validateCustomPermissionPatch({ edit_groups: true }).patch, { edit_groups: true });
    for (const v of [null, [], "x", { nope: true }, { validate: 1 }, JSON.parse('{"__proto__":true}')]) {
      assert.ok(p.validateCustomPermissionPatch(v).error, JSON.stringify(v));
    }
  });
  it("a custom role replaces manager permissions entirely", () => {
    const perms = p.defaultRolePermissions();
    const user = { role: "manager", customRoleId: 7, customPermissions: p.resolveCustomRolePermissions({ edit_group_rates: true }) };
    assert.equal(p.userHasPermission(user, perms, "edit_group_rates"), true);
    assert.equal(p.userHasPermission(user, perms, "validate"), false);
    assert.equal(p.userHasPermission({ role: "manager", customRoleId: 7 }, perms, "validate"), false, "fails closed");
    assert.equal(p.userHasPermission({ role: "manager" }, perms, "validate"), true);
  });
});
