// Role permissions per organization. Admin always has every permission.
// Defaults reproduce the behaviour from before permissions were configurable.
const PERMISSIONS = [
  { key: "excel_download", label: "Download Bot Excel & group reports", manager: true, agent: false },
  { key: "model_upload", label: "Upload / re-upload Model Excel", manager: true, agent: false },
  { key: "validate", label: "Validate SIs", manager: true, agent: false },
  { key: "slot_results", label: "Enter draw results", manager: true, agent: false },
  { key: "final_bill", label: "View Final Bill & PNG", manager: true, agent: true },
  { key: "validated_excel", label: "Download Validated .xlsm", manager: true, agent: false },
  { key: "bill_upload", label: "Upload / remove manual bills", manager: true, agent: false },
  { key: "bill_view", label: "View / download manual bills", manager: true, agent: true },
  { key: "edit_groups", label: "Edit assigned groups (times & agents)", manager: false, agent: false, agentLocked: true },
  { key: "edit_group_rates", label: "Edit rates & prizes of assigned groups", manager: false, agent: false },
];

const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);
const ROLES = ["manager", "agent"];

function defaultRolePermissions() {
  const out = { manager: {}, agent: {} };
  for (const p of PERMISSIONS) {
    out.manager[p.key] = p.manager;
    out.agent[p.key] = p.agent;
  }
  return out;
}

/** Merges stored overrides over defaults. `managersCanEditGroups` is the legacy column for edit_groups.manager. */
function resolveRolePermissions(stored, managersCanEditGroups) {
  const out = defaultRolePermissions();
  const src = stored && typeof stored === "object" ? stored : {};
  for (const role of ROLES) {
    const r = src[role] && typeof src[role] === "object" ? src[role] : {};
    for (const key of PERMISSION_KEYS) {
      if (typeof r[key] === "boolean") out[role][key] = r[key];
    }
  }
  if (typeof managersCanEditGroups === "boolean") out.manager.edit_groups = managersCanEditGroups;
  out.agent.edit_groups = false;
  return out;
}

/**
 * Validates a client patch `{ manager: { key: bool }, agent: { key: bool } }`.
 * Returns `{ patch }` or `{ error }`.
 */
function validatePermissionPatch(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "permissions object is required" };
  const patch = {};
  for (const role of Object.keys(body)) {
    if (!ROLES.includes(role)) return { error: `Unknown role '${role}'` };
    const r = body[role];
    if (!r || typeof r !== "object" || Array.isArray(r)) return { error: `Invalid permissions for ${role}` };
    patch[role] = {};
    for (const key of Object.keys(r)) {
      const def = PERMISSIONS.find((p) => p.key === key);
      if (!def) return { error: `Unknown permission '${key}'` };
      if (typeof r[key] !== "boolean") return { error: `Permission '${key}' must be true or false` };
      if (role === "agent" && def.agentLocked && r[key]) return { error: `Agents cannot be given '${key}'` };
      patch[role][key] = r[key];
    }
  }
  return { patch };
}

function userHasPermission(user, perms, key) {
  if (!user) return false;
  if (user.role === "admin") return true;
  if (!ROLES.includes(user.role)) return false;
  if (user.customRoleId != null) return PERMISSION_KEYS.includes(key) && user.customPermissions?.[key] === true;
  return Boolean(perms?.[user.role]?.[key]);
}

const RESERVED_ROLE_NAMES = new Set([
  "admin", "admins", "administrator", "administrators", "superadmin", "superadmins", "superadministrator",
  "manager", "managers", "agent", "agents", "owner", "root",
]);

/** Returns `{ name }` or `{ error }`. */
function validateRoleName(raw) {
  if (typeof raw !== "string") return { error: "Role name is required" };
  const name = raw.normalize("NFC").trim().replace(/ +/g, " ");
  if (name.length < 2 || name.length > 40) return { error: "Role name must be 2 to 40 characters" };
  if (!/^[\p{L}\p{M}\p{N} _.&()-]+$/u.test(name) || !/[\p{L}\p{N}]/u.test(name)) {
    return { error: "Role name can only use letters, numbers, spaces and - _ . & ( )" };
  }
  if (RESERVED_ROLE_NAMES.has(name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, ""))) {
    return { error: "That name is reserved for a built-in role" };
  }
  return { name };
}

/** Custom roles grant only what is explicitly true. */
function resolveCustomRolePermissions(stored) {
  const src = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  return Object.fromEntries(PERMISSION_KEYS.map((k) => [k, src[k] === true]));
}

function validateCustomPermissionPatch(body) {
  const r = validatePermissionPatch({ manager: body });
  return r.error ? r : { patch: r.patch.manager };
}

module.exports = {
  validateRoleName,
  resolveCustomRolePermissions,
  validateCustomPermissionPatch,
  PERMISSIONS,
  PERMISSION_KEYS,
  defaultRolePermissions,
  resolveRolePermissions,
  validatePermissionPatch,
  userHasPermission,
};
