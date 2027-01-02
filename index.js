const express = require("express");
const { createServer } = require("http");
const { Server } = require("socket.io");
const axios = require("axios");
const XLSX = require("xlsx");
const fs = require("fs");
const path = require("path");
const cors = require("cors");
const JSZip = require("jszip");
const { XMLParser, XMLBuilder } = require("fast-xml-parser");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const multer = require("multer");
require("dotenv").config();

const db = require("./db");
const { normalizePhoneDigits, canonicalPhone, phonesMatch } = require("./phone");
const {
  verifyPassword,
  hashPassword,
  createSessionToken,
  tokensEqual,
} = require("./auth");
const { decideWhatsappAccess } = require("./access");
const {
  PERMISSIONS,
  PERMISSION_KEYS,
  defaultRolePermissions,
  userHasPermission,
  validatePermissionPatch,
  validateRoleName,
  resolveCustomRolePermissions,
  validateCustomPermissionPatch,
} = require("./permissions");
const rateCfg = require("./rate-config");
const {
  normalizeUsername,
  isValidUsername,
  looksLikePhone,
  loginIdentifier,
} = require("./identity");
const { todayIndia, hourInTimeZone, minuteInTimeZone, DEFAULT_TZ } = require("./time");
const { createParseflowClient, isValidParseflowKey, maskParseflowKey, resolveParseflowConfig } = require("./parseflow-client");
const { DEFAULT_ALERT_LIMITS, parseAlertLimits, creditAlert, createCreditMeter } = require("./parseflow-credits");
const { createMonitorBridge } = require("./monitor-bridge");
const { resolveRunpodConfig } = require("./runpod-config");
const { createRunpodClient } = require("./runpod-client");
const { createRunpodManager } = require("./runpod-manager");

let runpodManager = null;
function getRunpodManager() {
  if (!runpodManager) {
    runpodManager = createRunpodManager({
      config: resolveRunpodConfig(),
      store: {
        get: (key) => db.getSetting(key),
        set: (key, value) => db.setSetting(key, value),
      },
    });
  }
  return runpodManager;
}

const parseflowConfig = resolveParseflowConfig();
const parseflow = createParseflowClient({ baseUrl: parseflowConfig.apiUrl, timeoutMs: 10000 });
const PARSEFLOW_WALLET_TTL_MS = 30 * 1000;
const parseflowWalletCache = new Map();
const creditsEnforced = async (orgId) => !parseflowConfig.testBypass || db.getCreditTestEnforcement(orgId);
const creditMeter = createCreditMeter({
  store: db,
  client: parseflow,
  creditsPerMessage: parseflowConfig.creditsPerMessage,
  isEnforced: creditsEnforced,
  onSpent: (orgId) => parseflowWalletCache.delete(orgId),
});
const {
  buildDashboardGroupRow,
  flattenMasterReportRows,
  buildSlotProgress,
  buildSlotGrid,
} = require("./dashboard-map");
const {
  extractMessages,
  waTimestampToDate,
  createKeyedSerialRunner,
  createSerialJobQueue,
  createThrottledNotifier,
} = require("./pipeline");
const {
  VALID_BOARDS,
  TICKET_KEYS,
  DEFAULT_RATE_CONFIG,
  vbaVal,
  stripXmlControlChars,
  extractResult4D,
  parseFilenameMeta,
  buildEditedJsonString,
  parseModelWorkbook,
  calculateKlReport,
  buildDailyReport,
  compareSlots,
  buildValidatedWorkbook,
  aggregateKlReports,
  buildKlSummaryWorkbook,
} = require("./kl-engine");
const WHATSAPP_DENIED =
  "This WhatsApp number is not registered. Ask an admin to add you as an agent.";
const whatsappOutbox = [];

function whatsappStubEnabled() {
  return process.env.WHATSAPP_STUB === "1";
}

async function resolveWhatsappAccess(from) {
  const [agentRow, tenantAdminRow] = await Promise.all([
    db.getAgentByPhoneDigits(from),
    db.getTenantAdminByPhoneDigits(from),
  ]);
  const decision = decideWhatsappAccess({
    from,
    adminPhones: process.env.ADMIN_WHATSAPP_PHONES || "",
    agent: agentRow,
    tenantAdmin: tenantAdminRow,
  });
  const orgIdToCheck =
    decision.role === "agent"
      ? decision.agent?.org_id
      : decision.role === "admin"
        ? decision.orgId
        : null;
  if (orgIdToCheck != null) {
    const org = await db.getOrganization(orgIdToCheck);
    if (!org || org.status !== "active") {
      return { role: "denied" };
    }
  }
  return decision;
}

async function whatsappCanAccessGroup(access, code) {
  if (!access || access.role === "denied") return false;
  if (access.role === "agent") return db.agentCanAccessGroup(access.agent.id, code);
  if (access.role === "admin" && access.orgId != null) {
    return db.groupInOrg(code, access.orgId);
  }
  return access.role === "admin";
}

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: "*" } });

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});
app.use(
  express.json({
    limit: "1mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(cors());

app.get(["/group/:code", "/group/:code/slots", "/group/:code/rates", "/group/:code/members", "/agent/:id", "/agent/:id/groups", "/manager/:id", "/manager/:id/groups"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.use("/superadmin", (req, res, next) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.get(["/superadmin/login", "/superadmin/login/"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "superadmin", "login.html"));
});
app.get(["/superadmin", "/superadmin/"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "superadmin", "index.html"));
});
app.get(["/pricing", "/pricing.html"], (req, res) => {
  res.redirect(302, parseflowConfig.pricingUrl);
});

app.use(
  express.static("public", {
    setHeaders: (res, filePath) => {
      if (/\.(html|js|css)$/i.test(filePath)) {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  })
);

const userState = {}; // in-memory cache; DB whatsapp_picks is the source of truth

function today() {
  return todayIndia();
}

const DASHBOARD_UPDATE_WINDOW_MS = Number(process.env.DASHBOARD_UPDATE_WINDOW_MS) || 2000;

const dashboardNotifier = createThrottledNotifier({
  windowMs: DASHBOARD_UPDATE_WINDOW_MS,
  emit: (orgId) => io.to(`org:${orgId}`).emit("dashboard-update"),
});

/** Tells dashboards of one org that data changed (at most one event per org per window). */
function notifyOrg(orgId) {
  if (orgId == null) return;
  dashboardNotifier.notify(String(orgId));
}

const groupOrgCache = new Map();
const GROUP_ORG_CACHE_MS = 60 * 1000;

async function notifyGroupOrg(groupCode) {
  try {
    const key = String(groupCode || "");
    const cached = groupOrgCache.get(key);
    let orgId = cached && Date.now() - cached.at < GROUP_ORG_CACHE_MS ? cached.orgId : undefined;
    if (orgId === undefined) {
      orgId = await db.getGroupOrgId(key);
      groupOrgCache.set(key, { orgId, at: Date.now() });
    }
    notifyOrg(orgId);
  } catch (err) {
    console.error("notifyGroupOrg:", err.message);
  }
}

const EXPORTS_DIR = path.join(__dirname, "exports");
const BILLS_DIR = path.join(__dirname, "uploads", "bills");
const MODEL_EXCELS_DIR = path.join(__dirname, "uploads", "model_excels");
const VALIDATED_EXCELS_DIR = path.join(__dirname, "uploads", "validated_excels");
const SESSION_TEMPLATE_PATH = path.join(__dirname, "template_excel", "lottery_output.xlsm");
const XLSM_MIME = "application/vnd.ms-excel.sheet.macroEnabled.12";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });
const xmlBuilder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: "@_" });

function ensureExportsDir() {
  fs.mkdirSync(EXPORTS_DIR, { recursive: true });
}

function ensureBillsDir() {
  fs.mkdirSync(BILLS_DIR, { recursive: true });
}

function ensureModelExcelsDir() {
  fs.mkdirSync(MODEL_EXCELS_DIR, { recursive: true });
}

function ensureValidatedExcelsDir() {
  fs.mkdirSync(VALIDATED_EXCELS_DIR, { recursive: true });
}

function mimeFromBillPath(filePath) {
  const ext = path.extname(filePath || "").toLowerCase();
  const map = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
  };
  return map[ext] || "application/octet-stream";
}

const billImageUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      ensureBillsDir();
      cb(null, BILLS_DIR);
    },
    filename: (req, file, cb) => {
      const id = String(req.params.id || "0");
      const ext = path.extname(file.originalname || "").toLowerCase();
      const safeExt = [".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(ext) ? ext : ".jpg";
      cb(null, `bill_${id}_${Date.now()}${safeExt}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|gif|webp)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error("Only JPEG, PNG, GIF, or WebP images are allowed"));
  },
});

const modelExcelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if ([".xlsm", ".xlsx"].includes(ext)) cb(null, true);
    else cb(new Error("Only .xlsm or .xlsx Excel files are allowed"));
  },
});

const EXPECTED_DIGITS_BY_BOARD = {
  A: 1,
  B: 1,
  C: 1,
  "1DALL": 1,
  AB: 2,
  BC: 2,
  AC: 2,
  "2DALL": 2,
  ABC: 3,
  "3DBox": 3,
  DABC: 4,
  "4DBox": 4,
};

async function userCanAccessGroup(user, groupCode) {
  if (!user) return false;
  if (user.role === "admin") return db.groupInOrg(groupCode, user.orgId);
  if (user.role === "agent") return db.agentCanAccessGroup(user.agentId, groupCode);
  if (user.role === "manager") return db.managerCanAccessGroup(user.managerId, groupCode);
  return false;
}

async function groupsForUser(user) {
  if (user.role === "admin") return db.getGroups(user.orgId);
  if (user.role === "manager") return db.getGroupsForManager(user.managerId);
  return db.getGroupsForAgent(user.agentId);
}

async function sessionsForUser(user, date) {
  if (user.role === "admin") return db.getSessions(date, user.orgId);
  if (user.role === "manager") return db.getSessionsForManager(user.managerId, date);
  return db.getSessionsForAgent(user.agentId, date);
}

async function statsForUser(user, date) {
  if (user.role === "admin") return db.getDashboardStats(date, user.orgId);
  if (user.role === "manager") return db.getDashboardStatsForManager(user.managerId, date);
  return db.getDashboardStatsForAgent(user.agentId, date);
}

function scopeOptsForUser(user) {
  if (user.role === "manager") return { managerId: user.managerId };
  if (user.role === "agent") return { agentId: user.agentId };
  return { orgId: user.orgId };
}

/** True if username is taken by any staff/admin account across all orgs. */
async function usernameTaken(username, { exceptTenantAdminId = null } = {}) {
  if (!username) return false;
  const admin = await db.getTenantAdminByUsername(username);
  if (admin && admin.id !== exceptTenantAdminId) return true;
  if (await db.getAgentByUsername(username)) return true;
  if (await db.getManagerByUsername(username)) return true;
  return false;
}

async function assertGroupAccess(req, res, code) {
  if (!(await userCanAccessGroup(req.user, code))) {
    res.status(403).json({ error: "Forbidden" });
    return false;
  }
  return true;
}

function parsePositiveIntId(v) {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).trim();
  if (!/^[1-9]\d{0,9}$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n <= 2147483647 ? n : null;
}

function safeStr(v) {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function isValidGroupCode(s) {
  return typeof s === "string" && /^[A-Z0-9_-]{1,40}$/.test(s);
}

function normalizeTimesList(times) {
  if (!Array.isArray(times) || times.length === 0 || times.length > 24) return null;
  const out = [];
  for (const t of times) {
    if (typeof t !== "string") return null;
    const clean = t.trim().toUpperCase();
    if (!clean || !/^[A-Z0-9: _-]{1,16}$/.test(clean)) return null;
    out.push(clean);
  }
  return out;
}

async function loadSessionBillForRequest(req, res) {
  const sessionId = parsePositiveIntId(req.params.id);
  if (!sessionId) {
    res.status(400).json({ error: "Invalid session" });
    return null;
  }
  const session = await db.getSessionById(sessionId);
  if (!session || !session.bill_image_path || !fs.existsSync(session.bill_image_path)) {
    res.status(404).json({ error: "Bill not found" });
    return null;
  }
  if (!(await userCanAccessGroup(req.user, session.group_code))) {
    res.status(403).json({ error: "Forbidden" });
    return null;
  }
  return session;
}

async function userCan(user, key) {
  if (user?.role === "admin") return true;
  if (user?.role !== "manager" && user?.role !== "agent") return false;
  if (user.customRoleId != null) return userHasPermission(user, null, key);
  return userHasPermission(user, await db.getRolePermissions(user.orgId), key);
}

function permissionDenied(res, key) {
  const label = PERMISSIONS.find((p) => p.key === key)?.label || key;
  return res.status(403).json({ code: "PERMISSION_DENIED", error: `Your role is not allowed to: ${label}` });
}

function requirePermission(key) {
  return async (req, res, next) => {
    try {
      if (!(await userCan(req.user, key))) return permissionDenied(res, key);
      next();
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

/** Role permission `key` plus access to the session's group. Sets req.billSession. */
function requireSessionPermission(key) {
  return async (req, res, next) => {
    try {
      if (!(await userCan(req.user, key))) return permissionDenied(res, key);
      const sessionId = parsePositiveIntId(req.params.id);
      if (!sessionId) {
        return res.status(400).json({ error: "Invalid session" });
      }
      const session = await db.getSessionById(sessionId);
      if (!session) return res.status(404).json({ error: "Session not found" });
      if (!(await userCanAccessGroup(req.user, session.group_code))) {
        return res.status(403).json({ error: "Forbidden" });
      }
      req.billSession = session;
      next();
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function colFromRef(cellRef = "") {
  return (cellRef.match(/^[A-Z]+/) || [""])[0];
}

function rowFromRef(cellRef = "") {
  return Number((cellRef.match(/\d+$/) || ["0"])[0]);
}

async function buildSessionWorkbookFromTemplate(messages, outputPath) {
  if (!fs.existsSync(SESSION_TEMPLATE_PATH)) {
    throw new Error(`Session template not found: ${SESSION_TEMPLATE_PATH}`);
  }

  const zip = await JSZip.loadAsync(fs.readFileSync(SESSION_TEMPLATE_PATH));
  const workbookXml = await zip.file("xl/workbook.xml").async("string");
  const relsXml = await zip.file("xl/_rels/workbook.xml.rels").async("string");

  const workbook = xmlParser.parse(workbookXml);
  const rels = xmlParser.parse(relsXml);

  const sheets = asArray(workbook.workbook?.sheets?.sheet);
  const targetSheet = sheets.find((s) => s["@_name"] === "Raw_Output");
  if (!targetSheet) throw new Error("Template sheet 'Raw_Output' not found");

  const targetRelId = targetSheet["@_r:id"];
  const relationships = asArray(rels.Relationships?.Relationship);
  const targetRel = relationships.find((r) => r["@_Id"] === targetRelId);
  if (!targetRel) throw new Error("Raw_Output relationship not found in workbook.xml.rels");

  const cleanRelTarget = String(targetRel["@_Target"] || "").replace(/^\/+/, "");
  const sheetPath = cleanRelTarget.startsWith("xl/")
    ? cleanRelTarget
    : path.posix.join("xl", cleanRelTarget);
  const sheetXml = await zip.file(sheetPath).async("string");
  const wsObj = xmlParser.parse(sheetXml);
  const worksheet = wsObj.worksheet;
  if (!worksheet?.sheetData) throw new Error("Raw_Output sheetData missing in template");

  const rows = asArray(worksheet.sheetData.row);
  const rowMap = new Map(rows.map((r) => [Number(r["@_r"] || 0), r]));

  // Clear previous generated values only in A/B columns from row 2 onwards.
  rows.forEach((row) => {
    const rowNum = Number(row["@_r"] || 0);
    if (rowNum < 2 || !row.c) return;
    const cells = asArray(row.c).filter((c) => {
      const col = colFromRef(c["@_r"]);
      return !(col === "A" || col === "B");
    });
    if (cells.length === 0) delete row.c;
    else row.c = cells;
  });

  messages.forEach((m, i) => {
    const rowNum = i + 2;
    let row = rowMap.get(rowNum);
    if (!row) {
      row = { "@_r": String(rowNum), c: [] };
      rows.push(row);
      rowMap.set(rowNum, row);
    }

    const existingCells = asArray(row.c).filter(Boolean);
    const otherCells = existingCells.filter((c) => {
      const col = colFromRef(c["@_r"]);
      return !(col === "A" || col === "B");
    });

    const aCell = { "@_r": `A${rowNum}`, v: i + 1 };
    const bCell = {
      "@_r": `B${rowNum}`,
      "@_t": "inlineStr",
      is: { t: { "@_xml:space": "preserve", "#text": stripXmlControlChars(m.content || "") } },
    };

    row.c = [aCell, bCell, ...otherCells];
  });

  rows.sort((a, b) => Number(a["@_r"] || 0) - Number(b["@_r"] || 0));
  worksheet.sheetData.row = rows;

  const currentRef = worksheet.dimension?.["@_ref"] || "A1:B1";
  const currentMaxRef = currentRef.includes(":") ? currentRef.split(":")[1] : currentRef;
  const maxCol = colFromRef(currentMaxRef) || "B";
  const maxRow = Math.max(rowFromRef(currentMaxRef), messages.length + 1);
  worksheet.dimension = { ...(worksheet.dimension || {}), "@_ref": `A1:${maxCol}${maxRow}` };

  let updatedSheetXml = xmlBuilder.build(wsObj);
  if (!updatedSheetXml.startsWith("<?xml")) {
    updatedSheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${updatedSheetXml}`;
  }

  zip.file(sheetPath, updatedSheetXml);
  const outBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  fs.writeFileSync(outputPath, outBuffer);
}

// ---------------- AUTH MIDDLEWARE ----------------
async function resolveUser(req, res, next) {
  const token = req.headers["x-auth-token"] || req.query.token;
  if (!token) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const result = await userFromToken(token);
  if (result.error === "disabled") {
    return res.status(403).json({ error: "This account has been disabled. Contact support." });
  }
  if (!result.user) return res.status(401).json({ error: "Unauthorized" });
  req.user = result.user;
  next();
}

/** Looks up a dashboard session token. Returns { user } or { error: "unauthorized" | "disabled" }. */
async function userFromToken(token) {
  if (!token) return { error: "unauthorized" };
  const t = String(token);
  let user = null;
  const tenantAdmin = await db.getTenantAdminBySessionToken(t);
  if (tenantAdmin && tokensEqual(t, String(tenantAdmin.session_token || ""))) {
    user = {
      role: "admin",
      orgId: tenantAdmin.org_id,
      tenantAdminId: tenantAdmin.id,
      username: tenantAdmin.username,
    };
  }
  if (!user) {
    const imp = await db.getImpersonation(t);
    if (imp) {
      user = {
        role: "admin",
        orgId: imp.org_id,
        impersonating: true,
        superAdminId: imp.super_admin_id,
        orgName: imp.org_name,
      };
    }
  }
  if (!user) {
    const agent = await db.getAgentBySessionToken(t);
    if (agent) {
      user = {
        role: "agent",
        orgId: agent.org_id,
        agentId: agent.id,
        phone: agent.phone,
        username: agent.username,
      };
    }
  }
  if (!user) {
    const manager = await db.getManagerBySessionToken(t);
    if (manager) {
      user = {
        role: "manager",
        orgId: manager.org_id,
        managerId: manager.id,
        phone: manager.phone,
        username: manager.username,
        customRoleId: manager.custom_role_id ?? null,
        customRoleName: manager.custom_role_name ?? null,
        customPermissions: manager.custom_role_id != null ? resolveCustomRolePermissions(manager.custom_permissions) : undefined,
      };
    }
  }
  if (!user) return { error: "unauthorized" };
  if (!user.impersonating) {
    const org = await db.getOrganization(user.orgId);
    if (!org || org.status !== "active") return { error: "disabled" };
  }
  return { user };
}

function denyImpersonation(req, res, next) {
  if (req.user?.impersonating) {
    return res.status(403).json({ error: "Not available while viewing as Super Admin" });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ error: "Admin only" });
  }
  next();
}

function requireAgent(req, res, next) {
  if (req.user?.role !== "agent") {
    return res.status(403).json({ error: "Agent only" });
  }
  next();
}

function requireManager(req, res, next) {
  if (req.user?.role !== "manager") {
    return res.status(403).json({ error: "Manager only" });
  }
  next();
}

// ---------------- WEBHOOK VERIFY ----------------
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (
    Boolean(process.env.VERIFY_TOKEN) &&
    typeof mode === "string" &&
    mode.length > 0 &&
    typeof token === "string" &&
    typeof challenge === "string" &&
    tokensEqual(token, process.env.VERIFY_TOKEN)
  ) {
    return res.status(200).type("text/plain").send(challenge);
  }
  res.sendStatus(403);
});

// ---------------- RECEIVE WEBHOOK ----------------
// Each message is saved to webhook_inbox (deduped by WhatsApp id) before Meta gets 200;
// the real work runs afterwards, in order per sender.
app.post("/webhook", async (req, res) => {
  const webhookSecret = process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET || "";
  if (webhookSecret && !whatsappStubEnabled()) {
    const sigHeader = String(req.headers["x-hub-signature-256"] || "");
    const expected =
      "sha256=" +
      crypto
        .createHmac("sha256", webhookSecret)
        .update(req.rawBody || Buffer.alloc(0))
        .digest("hex");
    if (!tokensEqual(sigHeader, expected)) {
      return res.sendStatus(401);
    }
  }

  const messages = extractMessages(req.body);
  if (!messages.length) return res.sendStatus(200);

  const stored = [];
  let failed = false;
  for (const msg of messages) {
    try {
      const row = await db.inboxInsert({
        waMessageId: msg.id ? String(msg.id) : null,
        sender: msg.from,
        payload: msg,
      });
      if (row) stored.push(row);
    } catch (err) {
      failed = true;
      console.error("Webhook inbox insert:", err.message);
      break;
    }
  }
  res.sendStatus(failed ? 500 : 200);
  for (const row of stored) scheduleInboxRow(row);
});

const senderRunner = createKeyedSerialRunner({
  onError: (err, key) => console.error(`Webhook worker (${key}):`, err.message),
});
const scheduledInboxIds = new Set();
const testHooks = { processingDelayMs: 0, exportFailures: 0 };

function scheduleInboxRow(row) {
  if (scheduledInboxIds.has(row.id)) return;
  scheduledInboxIds.add(row.id);
  const key = phoneMatchKeyForQueue(row.sender);
  senderRunner.run(key, async () => {
    try {
      if (testHooks.processingDelayMs > 0) {
        await new Promise((r) => setTimeout(r, testHooks.processingDelayMs));
      }
      const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
      await handleWhatsappMessage(payload);
      await db.inboxMarkProcessed(row.id);
    } catch (err) {
      console.error("Webhook error:", err.response?.data || err.message);
      console.error("Webhook stack:", err.stack);
      await db.inboxMarkProcessed(row.id, err.message || String(err)).catch(() => {});
    } finally {
      scheduledInboxIds.delete(row.id);
    }
  });
}

function phoneMatchKeyForQueue(sender) {
  return canonicalPhone(sender) || normalizePhoneDigits(sender) || String(sender || "");
}

async function handleWhatsappMessage(msg) {
  const from = String(msg.from);
  const access = await resolveWhatsappAccess(from);

  if (msg.type === "text") {
    const text = String(msg.text?.body ?? "").trim();
    if (!text) return;

    // Only the whole message counts, so "end 45 10" is still stored. The older slash forms keep working.
    const command = /^\/?(start|end)$/i.exec(text)?.[1].toLowerCase();
    if (access.role === "denied") {
      await sendText(from, WHATSAPP_DENIED);
    } else if (command === "start") {
      await sendGroupList(from);
    } else if (command === "end") {
      await finishSession(from);
    } else {
      const session = await db.getAnyActiveSessionForOwner(from);
      if (session) {
        const inserted = await db.addMessage(session.id, text, {
          waMessageId: msg.id ? String(msg.id) : null,
          sentAt: waTimestampToDate(msg.timestamp),
        });
        if (inserted) await notifyGroupOrg(session.group_code);
      }
    }
    return;
  }

  if (msg.type === "interactive") {
    const reply = String(
      msg.interactive?.list_reply?.id || msg.interactive?.button_reply?.id || ""
    );
    if (!reply) return;

    if (reply.startsWith("GROUP_")) {
        if (access.role === "denied") {
          await sendText(from, WHATSAPP_DENIED);
        } else {
          const code = reply.replace("GROUP_", "");
          if (!(await whatsappCanAccessGroup(access, code))) {
            await sendText(from, "You are not assigned to this group.");
          } else {
            userState[from] = { group: code };
            await db.setWhatsappPick(from, code);
            await sendTimeList(from, code);
          }
        }
      } else if (reply.startsWith("TIME_")) {
        const slot = reply.replace("TIME_", "");
        const picked = userState[from]?.group || (await db.getWhatsappPick(from))?.group_code;
        const group = picked ? String(picked).toUpperCase() : "";
        if (!group) {
          await sendText(from, "Please send Start to choose a group again, then pick a time.");
          return;
        }

        if (access.role === "denied") {
          await sendText(from, WHATSAPP_DENIED);
        } else if (!(await whatsappCanAccessGroup(access, group))) {
          await sendText(from, "You are not assigned to this group.");
        } else {
          const ownActive = await db.getAnyActiveSessionForOwner(from);
          if (ownActive) {
            await sendText(
              from,
              `You already have an active session (${ownActive.group_code} - ${ownActive.slot}). Send End first.`
            );
          } else {
            const existing = await db.getSessionByKey(group, slot, today());
            if (existing && ["started", "receiving"].includes(existing.status)) {
              await sendText(from, `${group} for ${slot} is already active by another admin.`);
            } else {
              try {
                await db.createSession(group, slot, from, today());
                delete userState[from];
                await db.clearWhatsappPick(from);
                await sendText(
                  from,
                  `✅ Session started for ${group} - ${slot}\nForward messages now.\nSend End when finished.`
                );
                await notifyGroupOrg(group);
              } catch (err) {
                if (err && (err.code === "SESSION_CONFLICT" || err.code === "23505")) {
                  const ownerConflict = String(err.constraint || "").includes("owner");
                  await sendText(
                    from,
                    ownerConflict
                      ? "You already have an active session. Send End first."
                      : `${group} for ${slot} is already active by another admin.`
                  );
                } else {
                  throw err;
                }
              }
            }
          }
        }
      }
    }
}

// ---------------- SEND GROUP LIST ----------------
async function sendGroupList(to) {
  const access = await resolveWhatsappAccess(to);
  if (access.role === "denied") {
    await sendText(to, WHATSAPP_DENIED);
    return;
  }
  const groups =
    access.role === "admin"
      ? await db.getGroups(access.orgId ?? null)
      : await db.getGroupsForAgent(access.agent.id);
  const rows = groups.map((g) => ({ id: "GROUP_" + g.code, title: g.code }));
  if (!rows.length) {
    await sendText(to, "No groups available for your account. Ask an admin to assign you to groups.");
    return;
  }
  await sendList(to, "Select Group", "Choose group", rows);
}

// ---------------- SEND TIME LIST ----------------
async function sendTimeList(to, code) {
  const access = await resolveWhatsappAccess(to);
  if (access.role === "denied") {
    await sendText(to, WHATSAPP_DENIED);
    return;
  }
  const group = await db.getGroup(code);
  if (!group) return;
  if (!(await whatsappCanAccessGroup(access, code))) {
    await sendText(to, "You are not assigned to this group.");
    return;
  }
  const rows = group.times.map((t) => ({ id: "TIME_" + t, title: t }));
  await sendList(to, `Timings for ${code}`, "Choose slot", rows);
}

// ---------------- GENERIC LIST ----------------
async function sendList(to, title, body, rows) {
  if (whatsappStubEnabled()) {
    whatsappOutbox.push({ to, type: "list", title, body, rows });
    return;
  }
  // Meta Cloud API allows at most 10 rows per interactive list message
  for (let offset = 0; offset < rows.length; offset += 10) {
    const chunk = rows.slice(offset, offset + 10);
    const pageSuffix =
      rows.length > 10 ? ` (${Math.floor(offset / 10) + 1}/${Math.ceil(rows.length / 10)})` : "";
    await axios.post(
      `https://graph.facebook.com/v23.0/${process.env.PHONE_NUMBER_ID}/messages`,
      {
        messaging_product: "whatsapp",
        to,
        type: "interactive",
        interactive: {
          type: "list",
          header: { type: "text", text: `${title}${pageSuffix}`.slice(0, 60) },
          body: { text: body },
          action: { button: "Open List", sections: [{ title: "Options", rows: chunk }] },
        },
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          "Content-Type": "application/json",
        },
      }
    );
  }
}

// ---------------- SEND TEXT ----------------
async function sendText(to, body) {
  if (whatsappStubEnabled()) {
    whatsappOutbox.push({ to, type: "text", body });
    return;
  }
  await axios.post(
    `https://graph.facebook.com/v23.0/${process.env.PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body },
    },
    {
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        "Content-Type": "application/json",
      },
    }
  );
}

// ---------------- END SESSION ----------------
async function finishSession(from) {
  const session = await db.getAnyActiveSessionForOwner(from);
  if (!session) {
    await sendText(from, "❌ No active session.");
    return;
  }

  const ended = await db.markSessionEnding(session.id);
  if (!ended) {
    await sendText(from, "❌ No active session.");
    return;
  }
  // Queue first so the dashboard Excel is built even if the WhatsApp reply fails.
  exportQueue.enqueue(ended.id);
  await notifyGroupOrg(ended.group_code);
  await sendText(
    from,
    `✅ Session completed\n\n` +
      `Group: ${ended.group_code}\n` +
      `Time slot: ${ended.slot}\n` +
      `Messages received: ${ended.message_count}\n\n` +
      `🎉 All done!\n🧾 Your results will be shared soon.`
  );
}

// ---------------- EXCEL EXPORT QUEUE ----------------
const EXPORT_MAX_ATTEMPTS = 3;

function exportRetryDelayMs(attempt) {
  if (whatsappStubEnabled()) return 50 * attempt;
  return 5000 * attempt;
}

function dateOnlyText(value) {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(value || today()).slice(0, 10);
}

async function exportSession(sessionId) {
  const session = await db.getSessionById(sessionId);
  if (!session || session.export_state !== "queued") return;

  const fileName = `${session.id}_${session.group_code}_${dateOnlyText(session.session_date)}_${session.slot}.xlsm`
    .replace(/[^\w.-]+/g, "_");
  const filePath = path.join(EXPORTS_DIR, fileName);
  let messages;
  try {
    if (testHooks.exportFailures > 0) {
      testHooks.exportFailures -= 1;
      throw new Error("Simulated Excel build failure");
    }
    messages = await db.getMessages(session.id);
    ensureExportsDir();
    await buildSessionWorkbookFromTemplate(messages, filePath);
    await db.completeExport(session.id, filePath);
  } catch (err) {
    console.error(`Excel export for session ${session.id}:`, err.message);
    const result = await db.failExport(session.id, EXPORT_MAX_ATTEMPTS);
    if (result?.export_state === "queued") {
      exportQueue.enqueueLater(session.id, exportRetryDelayMs(result.export_attempts));
    } else {
      await notifyGroupOrg(session.group_code);
    }
    return;
  }

  await notifyGroupOrg(session.group_code);
  await queueSessionAiProcess(session.id);
}

const exportQueue = createSerialJobQueue(exportSession, {
  onError: (err, id) => console.error(`Excel export queue (${id}):`, err.message),
});

function sessionHasModel(session) {
  return Boolean(session?.model_excel_path || session?.model_uploaded_at);
}

async function persistModelWorkbook(session, buffer, { mode = "reset", originalName = "model.xlsm", resumeLogMap = null, editedLogSet = null, onlyIfMissing = false } = {}) {
  const parsed = parseModelWorkbook(buffer);
  const unstorable = parsed.siBlocks.find((b) => [...String(b.confidence ?? "")].length > 32);
  if (unstorable) {
    const err = new Error(`SI.No ${unstorable.si_no}: Confidence is longer than 32 characters`);
    err.status = 400;
    throw err;
  }

  ensureModelExcelsDir();
  const ext = path.extname(originalName || "").toLowerCase() === ".xlsx" ? ".xlsx" : ".xlsm";
  const savedPath = path.join(MODEL_EXCELS_DIR, `model_${session.id}_${Date.now()}${ext}`);
  fs.writeFileSync(savedPath, buffer);

  const oldModelPath = session.model_excel_path;
  const oldValidatedPath = session.validated_excel_path;
  let updated;
  try {
    updated = await db.replaceSessionSiItems(session.id, parsed.siBlocks, {
      mode,
      modelExcelPath: savedPath,
      resumeLogMap: mode === "reset" ? (resumeLogMap ?? parsed.resumeLogMap) : null,
      editedLogSet: mode === "reset" ? (editedLogSet ?? parsed.editedLogSet) : null,
      onlyIfMissing,
    });
  } catch (dbErr) {
    unlinkQuietly(savedPath);
    if (dbErr.code === "MODEL_ALREADY_SAVED") return { skipped: true };
    throw dbErr;
  }

  if (oldModelPath && oldModelPath !== savedPath) unlinkQuietly(oldModelPath);
  if (oldValidatedPath) unlinkQuietly(oldValidatedPath);
  unlinkQuietly(path.join(VALIDATED_EXCELS_DIR, `validated_${session.id}.xlsm`));
  unlinkQuietly(path.join(VALIDATED_EXCELS_DIR, `validated_${session.id}.xlsx`));
  return { parsed, updated, savedPath };
}

async function markAiFailed(session, message) {
  await db.setSessionAiState(session.id, {
    status: "failed",
    error: message || "AI processing failed",
    finished: true,
  });
  await notifyGroupOrg(session.group_code);
}

async function processSessionAi(sessionId) {
  let cfg = resolveRunpodConfig();
  if (!cfg.enabled) return;

  let session = await db.getSessionById(sessionId);
  if (!session) return;
  if (sessionHasModel(session)) {
    await db.setSessionAiState(session.id, { status: "done", error: null, finished: true });
    return;
  }
  if (!session.excel_path || !fs.existsSync(session.excel_path)) {
    await markAiFailed(session, "Bot Excel file is missing");
    return;
  }

  if (cfg.manageGpu) {
    try {
      const ready = await getRunpodManager().ensureReady();
      cfg = { ...cfg, apiUrl: ready.apiUrl, podId: ready.podId };
    } catch (err) {
      await markAiFailed(session, err.message || "GPU could not be started");
      return;
    }
  }

  const charge = await creditMeter.charge({
    orgId: session.org_id,
    sessionId: session.id,
    messages: Number(session.message_count) || 0,
    description: `${session.group_code} · ${dateOnlyText(session.session_date)} · ${session.slot}`,
    isAdmin: true,
  });
  if (!charge.ok) {
    await markAiFailed(session, charge.error || "ParseFlow credits could not be charged");
    return;
  }

  await db.setSessionAiState(session.id, { status: "running", error: null, started: true });
  await notifyGroupOrg(session.group_code);

  const destPath = path.join(MODEL_EXCELS_DIR, `ai_${session.id}_${Date.now()}.xlsm`);
  try {
    ensureModelExcelsDir();
    const client = createRunpodClient({
      baseUrl: cfg.apiUrl,
      apiKey: cfg.apiKey,
      pollIntervalMs: cfg.pollIntervalMs,
      pollTimeoutMs: cfg.pollTimeoutMs,
      requestTimeoutMs: cfg.requestTimeoutMs,
    });
    if (session.ai_job_id && session.ai_status === "running") {
      try {
        await client.resumeJob(session.ai_job_id, destPath);
      } catch (resumeErr) {
        if (!/404|not found/i.test(resumeErr.message || "")) throw resumeErr;
        await client.processFile(session.excel_path, destPath, {
          onJobId: (jobId) => db.setSessionAiState(session.id, { jobId }),
        });
      }
    } else {
      await client.processFile(session.excel_path, destPath, {
        onJobId: (jobId) => db.setSessionAiState(session.id, { jobId }),
      });
    }

    session = await db.getSessionById(session.id);
    if (sessionHasModel(session)) {
      unlinkQuietly(destPath);
      await db.setSessionAiState(session.id, { status: "done", error: null, finished: true });
      await notifyGroupOrg(session.group_code);
      return;
    }

    const buffer = fs.readFileSync(destPath);
    unlinkQuietly(destPath);
    const ingested = await persistModelWorkbook(session, buffer, {
      mode: "reset",
      originalName: path.basename(session.excel_path).replace(/\.xlsm$/i, "_BILL.xlsm"),
      onlyIfMissing: true,
    });
    if (ingested?.skipped) {
      await db.setSessionAiState(session.id, { status: "done", error: null, finished: true });
      await notifyGroupOrg(session.group_code);
      return;
    }
    await db.setSessionAiState(session.id, { status: "done", error: null, finished: true });
    await notifyGroupOrg(session.group_code);
  } catch (err) {
    unlinkQuietly(destPath);
    session = await db.getSessionById(sessionId);
    if (sessionHasModel(session)) {
      await db.setSessionAiState(sessionId, { status: "done", error: null, finished: true });
      await notifyGroupOrg(session.group_code);
      return;
    }
    console.error(`RunPod process for session ${sessionId}:`, err.message);
    await markAiFailed(session || { id: sessionId, group_code: session?.group_code }, err.message);
  }
  if (cfg.manageGpu) getRunpodManager().noteActivity();
}

const aiQueue = createSerialJobQueue(processSessionAi, {
  onError: (err, id) => console.error(`RunPod queue (${id}):`, err.message),
});

async function queueSessionAiProcess(sessionId) {
  const cfg = resolveRunpodConfig();
  if (!cfg.enabled) return false;
  const session = await db.getSessionById(sessionId);
  if (!session || session.status !== "excel_ready" || sessionHasModel(session) || !session.excel_path) return false;
  await db.setSessionAiState(sessionId, { status: "queued", error: null });
  aiQueue.enqueue(sessionId);
  await notifyGroupOrg(session.group_code);
  return true;
}

async function runRecovery() {
  const pending = await db.inboxPending();
  for (const row of pending) scheduleInboxRow(row);
  const exports = await db.sessionsPendingExport();
  for (const id of exports) exportQueue.enqueue(id);
  const pendingAi = resolveRunpodConfig().enabled ? await db.sessionsPendingAiProcess() : [];
  for (const id of pendingAi) aiQueue.enqueue(id);
  const pruned = await db.inboxPrune(7);
  if (pending.length || exports.length || pendingAi.length || pruned) {
    console.log(
      `Recovery: ${pending.length} webhook message(s), ${exports.length} Excel export(s), ${pendingAi.length} AI job(s), pruned ${pruned}`
    );
  }
  return { inbox: pending.length, exports: exports.length, ai: pendingAi.length, pruned };
}

async function waitForPipelineIdle() {
  for (let i = 0; i < 50; i += 1) {
    await senderRunner.idle();
    await exportQueue.idle();
    await aiQueue.idle();
    if (senderRunner.pending === 0 && exportQueue.size === 0 && aiQueue.size === 0) return;
  }
}

// ---------------- AUTH: LOGIN ----------------
app.post("/api/login", async (req, res) => {
  try {
    const bodyObj = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const { role, password } = bodyObj;
    const identifier = loginIdentifier(bodyObj);
    if (!identifier || typeof password !== "string" || !password || password.length > 256) {
      return res.status(400).json({ error: "Username or phone, and password, are required" });
    }

    async function tryStaffLogin(kind) {
      const getters =
        kind === "manager"
          ? {
              byUser: db.getManagerByUsername,
              byPhone: db.getManagerByPhoneDigits,
              withHash: db.getManagerWithHash,
              setToken: db.setManagerSessionToken,
            }
          : {
              byUser: db.getAgentByUsername,
              byPhone: db.getAgentByPhoneDigits,
              withHash: db.getAgentWithHash,
              setToken: db.setAgentSessionToken,
            };
      let found = await getters.byUser(identifier);
      if (!found && looksLikePhone(identifier)) {
        found = await getters.byPhone(identifier);
      }
      if (!found) return null;
      const full = await getters.withHash(found.id);
      if (!bcrypt.compareSync(password, full.password_hash)) {
        return { error: 401 };
      }
      const org = await db.getOrganization(full.org_id);
      if (!org || org.status !== "active") return { error: 403 };
      const sessionToken = crypto.randomBytes(32).toString("hex");
      await getters.setToken(found.id, sessionToken);
      if (kind === "manager") {
        return {
          success: true,
          role: "manager",
          token: sessionToken,
          managerId: found.id,
          phone: found.phone,
          username: found.username,
        };
      }
      return {
        success: true,
        role: "agent",
        token: sessionToken,
        agentId: found.id,
        phone: found.phone,
        username: found.username,
      };
    }

    const DISABLED_MSG = "This account has been disabled. Contact support.";

    if (role === "agent") {
      const result = await tryStaffLogin("agent");
      if (result?.error === 403) return res.status(403).json({ error: DISABLED_MSG });
      if (result?.error === 401 || !result) {
        return res.status(401).json({ error: "Invalid username/phone or password" });
      }
      return res.json(result);
    }

    if (role === "manager") {
      const result = await tryStaffLogin("manager");
      if (result?.error === 403) return res.status(403).json({ error: DISABLED_MSG });
      if (result?.error === 401 || !result) {
        return res.status(401).json({ error: "Invalid username/phone or password" });
      }
      return res.json(result);
    }

    // Auto-detect: agent → manager → admin
    if (!role) {
      const asAgent = await tryStaffLogin("agent");
      if (asAgent && !asAgent.error) return res.json(asAgent);
      if (asAgent?.error === 403) return res.status(403).json({ error: DISABLED_MSG });
      if (asAgent?.error === 401) {
        return res.status(401).json({ error: "Invalid username/phone or password" });
      }
      const asManager = await tryStaffLogin("manager");
      if (asManager && !asManager.error) return res.json(asManager);
      if (asManager?.error === 403) return res.status(403).json({ error: DISABLED_MSG });
      if (asManager?.error === 401) {
        return res.status(401).json({ error: "Invalid username/phone or password" });
      }
    }

    const tenantAdmin = await db.getTenantAdminByLogin(normalizeUsername(identifier) || identifier);
    if (tenantAdmin && verifyPassword(password, tenantAdmin.password_hash)) {
      const org = await db.getOrganization(tenantAdmin.org_id);
      if (!org || org.status !== "active") {
        return res.status(403).json({ error: "This account has been disabled. Contact support." });
      }
      const sessionToken = createSessionToken();
      await db.updateTenantAdmin(tenantAdmin.id, { sessionToken });
      return res.json({
        success: true,
        role: "admin",
        token: sessionToken,
        username: tenantAdmin.username,
        orgId: tenantAdmin.org_id,
        orgName: org.name,
      });
    }
    res.status(401).json({ error: "Invalid username/phone or password" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/me", resolveUser, async (req, res) => {
  const org = await db.getOrganization(req.user.orgId);
  const orgInfo = { orgId: req.user.orgId, orgName: org?.name || "" };
  const rolePerms = await db.getRolePermissions(req.user.orgId);
  const permissions = Object.fromEntries(
    PERMISSION_KEYS.map((k) => [k, userHasPermission(req.user, rolePerms, k)])
  );
  if (req.user.role === "admin") {
    let username = req.user.username;
    if (!username) {
      const primary = await db.getPrimaryTenantAdmin(req.user.orgId);
      username = primary?.username || "admin";
    }
    return res.json({ ...req.user, ...orgInfo, username, permissions });
  }
  if (req.user.role === "manager") {
    const { customPermissions, ...me } = req.user;
    return res.json({
      ...me,
      ...orgInfo,
      managers_can_edit_groups: permissions.edit_groups,
      permissions,
    });
  }
  res.json({ ...req.user, ...orgInfo, permissions });
});

// ---------------- API: GROUPS (Protected) ----------------
app.get("/api/groups", resolveUser, async (req, res) => {
  try {
    const groups = await groupsForUser(req.user);
    res.json(groups);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/groups", resolveUser, requireAdmin, async (req, res) => {
  try {
    const { code, times, agentIds, managerIds } = req.body || {};
    const normalized = typeof code === "string" ? code.trim().toUpperCase() : "";
    const cleanTimes = normalizeTimesList(times);
    if (!isValidGroupCode(normalized) || !cleanTimes) {
      return res.status(400).json({ error: "Invalid group data" });
    }
    if (await db.getGroup(normalized)) {
      return res.status(409).json({ error: "Group code already exists" });
    }
    const orgId = req.user.orgId;
    await db.addGroup(
      normalized,
      cleanTimes,
      await db.filterIdsInOrg("agents", Array.isArray(agentIds) ? agentIds : [], orgId),
      await db.filterIdsInOrg("managers", Array.isArray(managerIds) ? managerIds : [], orgId),
      orgId
    );
    notifyOrg(req.user.orgId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Parses { add: [], remove: [] } into unique, disjoint lists, or returns null. */
function parseAssignDelta(v, norm) {
  if (!rateCfg.isObj(v) || Object.keys(v).some((k) => k !== "add" && k !== "remove")) return null;
  const out = {};
  for (const k of ["add", "remove"]) {
    const list = v[k] === undefined ? [] : v[k];
    if (!Array.isArray(list) || list.length > 5000) return null;
    const vals = list.map(norm);
    if (vals.some((x) => !x)) return null;
    out[k] = [...new Set(vals)];
  }
  const adding = new Set(out.add);
  return out.remove.some((x) => adding.has(x)) ? null : out;
}
function parseMemberChanges(v) {
  if (!rateCfg.isObj(v) || Object.keys(v).some((k) => k !== "agents" && k !== "managers")) return null;
  const out = {};
  for (const k of ["agents", "managers"]) {
    if (v[k] === undefined) continue;
    out[k] = parseAssignDelta(v[k], (x) => (typeof x === "number" ? parsePositiveIntId(x) : null));
    if (!out[k]) return null;
  }
  return Object.keys(out).length ? out : null;
}
const BAD_ASSIGNMENT = { error: "Invalid assignment changes" };

app.patch("/api/groups/:code/members", resolveUser, async (req, res) => {
  try {
    const { role, orgId, managerId } = req.user;
    if (role !== "admin" && role !== "manager") return res.status(403).json({ error: "Forbidden" });
    if (role === "manager" && !(await userCan(req.user, "edit_groups"))) return permissionDenied(res, "edit_groups");
    if (role === "manager" && req.body?.managers !== undefined) {
      return res.status(403).json({ error: "Managers cannot change manager assignments" });
    }
    const code = String(req.params.code || "").trim();
    if (!isValidGroupCode(code)) return role === "admin" ? res.status(404).json({ error: "Group not found" }) : res.status(403).json({ error: "Forbidden" });
    const changes = parseMemberChanges(req.body);
    if (!changes) return res.status(400).json(BAD_ASSIGNMENT);
    const out = await db.changeGroupMembers(orgId, code, changes, role === "manager" ? managerId : null);
    notifyOrg(orgId);
    res.json({ success: true, ...out });
  } catch (err) {
    sendWriteError(res, err);
  }
});

for (const kind of ["agents", "managers"]) {
  app.patch(`/api/${kind}/:id/groups`, resolveUser, requireAdmin, async (req, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: `Invalid ${kind.slice(0, -1)} id` });
      const delta = rateCfg.isObj(req.body) && (req.body.add !== undefined || req.body.remove !== undefined)
        ? parseAssignDelta(req.body, (c) => { const s = typeof c === "string" ? c.trim().toUpperCase() : ""; return isValidGroupCode(s) ? s : null; })
        : null;
      if (!delta) return res.status(400).json(BAD_ASSIGNMENT);
      const groups = await db.changeMemberGroups(req.user.orgId, kind, id, delta);
      notifyOrg(req.user.orgId);
      res.json({ success: true, groups });
    } catch (err) {
      sendWriteError(res, err);
    }
  });
}

app.put("/api/groups/:code", resolveUser, async (req, res) => {
  try {
    const { newCode, times, agentIds, managerIds } = req.body || {};
    const target = typeof newCode === "string" ? newCode.trim().toUpperCase() : "";
    const cleanTimes = normalizeTimesList(times);
    if (!isValidGroupCode(target) || !cleanTimes) {
      return res.status(400).json({ error: "Invalid group data" });
    }
    const code = String(req.params.code || "").trim();

    const orgId = req.user.orgId;
    let members;
    if (req.body?.members !== undefined && (req.user.role === "admin" || (req.user.role === "manager" && (await userCan(req.user, "edit_groups"))))) {
      if (req.user.role === "manager" && req.body.members?.managers !== undefined) {
        return res.status(403).json({ error: "Managers cannot change manager assignments" });
      }
      const changes = parseMemberChanges(req.body.members);
      if (!changes || agentIds !== undefined || managerIds !== undefined) return res.status(400).json(BAD_ASSIGNMENT);
      members = { orgId, changes, byManager: req.user.role === "manager" ? req.user.managerId : null };
    }
    if (req.user.role === "admin") {
      if (!(await db.groupInOrg(code, orgId))) {
        return res.status(404).json({ error: "Group not found" });
      }
      if (target !== code.trim().toUpperCase() && (await db.getGroup(target))) {
        return res.status(409).json({ error: "Group code already exists" });
      }
      await db.updateGroup(
        code,
        target,
        cleanTimes,
        Array.isArray(agentIds) ? await db.filterIdsInOrg("agents", agentIds, orgId) : undefined,
        Array.isArray(managerIds) ? await db.filterIdsInOrg("managers", managerIds, orgId) : undefined,
        members
      );
      groupOrgCache.clear();
      notifyOrg(req.user.orgId);
      return res.json({ success: true });
    }

    if (req.user.role === "manager") {
      const canEdit = await userCan(req.user, "edit_groups");
      if (!canEdit) {
        return res.status(403).json({ error: "Managers cannot edit groups" });
      }
      if (!(await db.managerCanAccessGroup(req.user.managerId, code))) {
        return res.status(403).json({ error: "Forbidden" });
      }
      if (target !== code.trim().toUpperCase()) {
        return res.status(403).json({ error: "Managers cannot rename groups" });
      }
      if (managerIds !== undefined) {
        return res.status(403).json({ error: "Managers cannot change manager assignments" });
      }
      await db.updateGroup(
        code,
        code.trim().toUpperCase(),
        cleanTimes,
        Array.isArray(agentIds) ? await db.filterIdsInOrg("agents", agentIds, orgId) : undefined,
        undefined,
        members
      );
      notifyOrg(req.user.orgId);
      return res.json({ success: true });
    }

    return res.status(403).json({ error: "Forbidden" });
  } catch (err) {
    if (err.status) return sendWriteError(res, err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/groups/:code", resolveUser, requireAdmin, async (req, res) => {
  try {
    if (!(await db.groupInOrg(req.params.code, req.user.orgId))) {
      return res.status(404).json({ error: "Group not found" });
    }
    const groupSessions = await db.getSessionsByGroup(req.params.code);
    for (const s of groupSessions) {
      unlinkQuietly(s.bill_image_path);
      unlinkQuietly(s.excel_path);
      unlinkQuietly(s.model_excel_path);
      unlinkQuietly(s.validated_excel_path);
      unlinkQuietly(path.join(VALIDATED_EXCELS_DIR, `validated_${s.id}.xlsm`));
      unlinkQuietly(path.join(VALIDATED_EXCELS_DIR, `validated_${s.id}.xlsx`));
    }
    await db.deleteGroup(req.params.code);
    groupOrgCache.clear();
    notifyOrg(req.user.orgId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- API: DASHBOARD ----------------
app.get("/api/dashboard/sessions", resolveUser, async (req, res) => {
  try {
    const date = resolveDateParam(req.query.date);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const sessions = await sessionsForUser(req.user, date);
    const groups = await groupsForUser(req.user);

    const byGroup = {};
    for (const s of sessions) {
      if (!byGroup[s.group_code]) byGroup[s.group_code] = [];
      byGroup[s.group_code].push(s);
    }
    const result = groups.map((g) => buildDashboardGroupRow(g, byGroup[g.code] || []));

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const hasFinalBill = (s) =>
  Boolean(s.model_excel_path || s.model_uploaded_at) &&
  (Boolean(s.validated_at) || (Number(s.approved_si) || 0) === (Number(s.total_si) || 0));

/** Per-group view: each configured time slot + session on a given date (admin + assigned agents). */
app.get("/api/dashboard/groups/:code/slot-detail", resolveUser, async (req, res) => {
  try {
    const code = String(req.params.code || "")
      .trim()
      .toUpperCase();
    if (!code) return res.status(400).json({ error: "Invalid group code" });
    const date = resolveDateParam(req.query.date);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const group = await db.getGroup(code);
    if (!group) return res.status(404).json({ error: "Group not found" });
    if (!(await assertGroupAccess(req, res, code))) return;
    const sessions = await db.getSessionsForGroupAndDate(code, date);
    const bySlot = {};
    for (const s of sessions) {
      const prev = bySlot[s.slot];
      if (!prev || new Date(s.created_at) > new Date(prev.created_at)) {
        bySlot[s.slot] = s;
      }
    }
    const times = Array.isArray(group.times) ? group.times : [];
    const slots = times.map((slot) => {
      const session = bySlot[slot] || null;
      return {
        slot,
        session: session
          ? {
              id: session.id,
              status: session.status,
              message_count: session.message_count,
              owner_phone: session.owner_phone,
              created_at: session.created_at,
              ended_at: session.ended_at,
              has_excel: Boolean(session.excel_path),
              has_bill: Boolean(session.bill_image_path),
              has_model_excel: Boolean(session.model_excel_path || session.model_uploaded_at),
              ai_status: session.ai_status || null,
              ai_error: session.ai_error || null,
              total_si: Number(session.total_si) || 0,
              approved_si: Number(session.approved_si) || 0,
              edited_si: Number(session.edited_si) || 0,
              is_validated:
                Boolean(session.validated_at) ||
                (Boolean(session.model_excel_path || session.model_uploaded_at) &&
                  (Number(session.approved_si) || 0) === (Number(session.total_si) || 0)),
              slot_result: session.slot_result || null,
            }
          : null,
      };
    });
    res.json({
      code: group.code,
      date,
      times,
      slots,
      // Counts every session of the day, including ones the slot cards do not show.
      dailyBill: { ready: sessions.filter(hasFinalBill).length, total: sessions.length },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/dashboard/sessions/:id", resolveUser, async (req, res) => {
  try {
    const sid = parsePositiveIntId(req.params.id);
    if (!sid) return res.status(400).json({ error: "Invalid session id" });
    const session = await db.getSessionById(sid);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!(await assertGroupAccess(req, res, session.group_code))) return;
    const messages = await db.getMessages(session.id);
    const { excel_path, bill_image_path, model_excel_path, validated_excel_path, ai_job_id, ...rest } = session;
    res.json({
      ...rest,
      has_excel: Boolean(excel_path),
      has_bill: Boolean(bill_image_path),
      has_model_excel: Boolean(model_excel_path || rest.model_uploaded_at),
      ai_status: rest.ai_status || null,
      ai_error: rest.ai_error || null,
      messages,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post(
  "/api/sessions/:id/bill",
  resolveUser,
  requireSessionPermission("bill_upload"),
  (req, res, next) => {
    billImageUpload.single("bill")(req, res, (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || "Upload failed" });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });
      const sessionId = Number(req.params.id);
      if (!Number.isFinite(sessionId)) {
        try {
          fs.unlinkSync(req.file.path);
        } catch {}
        return res.status(400).json({ error: "Invalid session" });
      }
      const session = req.billSession || (await db.getSessionById(sessionId));
      if (!session) {
        try {
          fs.unlinkSync(req.file.path);
        } catch {}
        return res.status(404).json({ error: "Session not found" });
      }
      if (session.bill_image_path && fs.existsSync(session.bill_image_path)) {
        try {
          fs.unlinkSync(session.bill_image_path);
        } catch {}
      }
      await db.setSessionBillImagePath(sessionId, req.file.path);
      notifyOrg(req.user.orgId);
      res.json({ success: true });
    } catch (e) {
      if (req.file?.path) {
        try {
          fs.unlinkSync(req.file.path);
        } catch {}
      }
      res.status(500).json({ error: e.message });
    }
  }
);

app.delete("/api/sessions/:id/bill", resolveUser, requireSessionPermission("bill_upload"), async (req, res) => {
  try {
    const sessionId = Number(req.params.id);
    if (!Number.isFinite(sessionId)) {
      return res.status(400).json({ error: "Invalid session" });
    }
    const session = req.billSession || (await db.getSessionById(sessionId));
    if (!session) return res.status(404).json({ error: "Session not found" });
    const oldPath = await db.clearSessionBillImage(sessionId);
    if (oldPath && fs.existsSync(oldPath)) {
      try {
        fs.unlinkSync(oldPath);
      } catch {}
    }
    notifyOrg(req.user.orgId);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/sessions/:id/bill/view", resolveUser, requirePermission("bill_view"), async (req, res) => {
  try {
    const session = await loadSessionBillForRequest(req, res);
    if (!session) return;
    const abs = path.resolve(session.bill_image_path);
    res.setHeader("Content-Type", mimeFromBillPath(abs));
    res.setHeader("Cache-Control", "private, max-age=120");
    res.setHeader("Content-Disposition", 'inline; filename="bill"');
    res.sendFile(abs);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/sessions/:id/bill/file", resolveUser, requirePermission("bill_view"), async (req, res) => {
  try {
    const session = await loadSessionBillForRequest(req, res);
    if (!session) return;
    const abs = path.resolve(session.bill_image_path);
    const base = `bill-${session.group_code}-${session.slot}-${session.session_date}`
      .replace(/[^\w.-]+/g, "_")
      .slice(0, 120);
    const ext = path.extname(abs) || ".jpg";
    res.setHeader("Content-Type", mimeFromBillPath(abs));
    res.setHeader("Content-Disposition", `attachment; filename="${base}${ext}"`);
    res.sendFile(abs);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------------- API: IN-APP BILLING (MODEL UPLOAD, VALIDATION, RESULTS, FINAL BILL, KL SUMMARY) ----------------

function actorLabel(user) {
  if (!user) return "unknown";
  return String(user.username || user.role || "user").slice(0, 80);
}

function isIsoDateStr(s) {
  if (typeof s !== "string") return false;
  const t = s.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return false;
  const d = new Date(`${t}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t;
}

function resolveDateParam(raw, fallback = today()) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  return isIsoDateStr(t) ? t : null;
}

app.post(
  "/api/sessions/:id/model-excel",
  resolveUser,
  requireSessionPermission("model_upload"),
  (req, res, next) => {
    modelExcelUpload.single("file")(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message || "Excel upload failed" });
      next();
    });
  },
  async (req, res) => {
    try {
      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ error: "No Excel file uploaded" });
      }
      const session = req.billSession;
      if (["idle", "started", "receiving"].includes(String(session.status || ""))) {
        return res.status(409).json({
          code: "SESSION_ACTIVE",
          error: "Session is still active. Send End on WhatsApp first before uploading Model Excel.",
        });
      }
      const sessionDate = dateOnlyText(session.session_date);
      const force = req.query.force === "1" || safeStr(req.body?.force) === "1";
      const rawMode = safeStr(typeof req.query.mode === "string" ? req.query.mode : req.body?.mode).trim();
      if (
        (Number(session.approved_si) || 0) > 0 &&
        rawMode !== "keep_approved" &&
        rawMode !== "reset"
      ) {
        return res.status(409).json({
          code: "OVERWRITE_MODE_REQUIRED",
          error: `This session already has ${session.approved_si} approved SI(s). Choose keep_approved or reset.`,
          approvedSi: Number(session.approved_si) || 0,
          totalSi: Number(session.total_si) || 0,
        });
      }
      const mode = rawMode === "keep_approved" ? "keep_approved" : "reset";

      if (!force) {
        const meta = parseFilenameMeta(req.file.originalname);
        if (meta) {
          const groupMismatch = meta.groupCode.toUpperCase() !== String(session.group_code || "").toUpperCase();
          const slotMismatch = meta.slot.toUpperCase() !== String(session.slot || "").toUpperCase();
          const dateMismatch = meta.date !== sessionDate;
          if (groupMismatch || slotMismatch || dateMismatch) {
            return res.status(409).json({
              code: "FILENAME_MISMATCH",
              error: `Filename (${meta.groupCode} · ${meta.date} · ${meta.slot}) does not match session (${session.group_code} · ${sessionDate} · ${session.slot}). Confirm to upload anyway.`,
              expected: { groupCode: session.group_code, date: sessionDate, slot: session.slot },
              detected: meta,
            });
          }
        }
      }

      let parsed;
      try {
        parsed = parseModelWorkbook(req.file.buffer);
      } catch (parseErr) {
        return res.status(400).json({ error: parseErr.message });
      }

      const unstorable = parsed.siBlocks.find((b) => [...String(b.confidence ?? "")].length > 32);
      if (unstorable) return res.status(400).json({ error: `SI.No ${unstorable.si_no}: Confidence is longer than 32 characters` });

      const charge = await creditMeter.charge({
        orgId: session.org_id,
        sessionId: session.id,
        messages: Number(session.message_count) || parsed.siBlocks.length,
        description: `${session.group_code} · ${sessionDate} · ${session.slot}`,
        isAdmin: req.user.role === "admin",
      });
      if (!charge.ok) return res.status(charge.status).json({ code: charge.code, error: charge.error });

      let ingested;
      try {
        ingested = await persistModelWorkbook(session, req.file.buffer, {
          mode,
          originalName: req.file.originalname,
          resumeLogMap: parsed.resumeLogMap,
          editedLogSet: parsed.editedLogSet,
        });
      } catch (ingestErr) {
        if (ingestErr.status === 400) return res.status(400).json({ error: ingestErr.message });
        throw ingestErr;
      }

      await db.setSessionAiState(session.id, { status: "done", error: null, finished: true });
      notifyOrg(req.user.orgId);
      res.json({
        success: true,
        sessionId: session.id,
        totalSi: ingested.updated.total_si,
        approvedSi: ingested.updated.approved_si,
        editedSi: ingested.updated.edited_si,
        isValidated: Boolean(ingested.updated.validated_at),
        creditsCharged: req.user.role === "admin" ? charge.creditsCharged : 0,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

app.post("/api/sessions/:id/ai-process", resolveUser, requireSessionPermission("model_upload"), async (req, res) => {
  try {
    const session = req.billSession;
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (["idle", "started", "receiving"].includes(String(session.status || ""))) {
      return res.status(409).json({ error: "Session is still active. Send End on WhatsApp first." });
    }
    if (sessionHasModel(session)) {
      return res.status(409).json({ error: "Model Excel is already saved for this session" });
    }
    if (!session.excel_path || !fs.existsSync(session.excel_path)) {
      return res.status(404).json({ error: "Bot Excel is not ready yet" });
    }
    if (!resolveRunpodConfig().enabled) {
      return res.status(503).json({ error: "Automatic AI processing is not configured" });
    }
    if (session.ai_status === "queued" || session.ai_status === "running") {
      return res.status(409).json({ error: "AI processing is already running" });
    }
    const queued = await queueSessionAiProcess(session.id);
    if (!queued) return res.status(409).json({ error: "AI processing could not be started" });
    res.json({ success: true, sessionId: session.id, ai_status: "queued" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/sessions/:id/validation", resolveUser, requireSessionPermission("validate"), async (req, res) => {
  try {
    const session = await db.getSessionById(Number(req.params.id));
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!session.model_excel_path && !session.model_uploaded_at) {
      return res.status(404).json({ error: "Model Excel has not been uploaded yet" });
    }
    const items = await db.getSessionSiItems(session.id);
    const firstUnapproved = items.find((it) => !it.is_approved);
    const rates = await db.getSessionRateConfig(session);
    res.json({
      session: {
        id: session.id,
        group_code: session.group_code,
        slot: session.slot,
        session_date: dateOnlyText(session.session_date),
        total_si: session.total_si,
        approved_si: session.approved_si,
        edited_si: session.edited_si,
        is_validated: Boolean(session.validated_at) || session.approved_si === session.total_si,
      },
      slotResult: session.slot_result || null,
      validBoards: VALID_BOARDS,
      // Approving regenerates the bill, so warn against the current ranges.
      priceBands: rateCfg.priceBands(rates.current),
      ratesOutdated: rates.outdated,
      items,
      resumeSiNo: firstUnapproved ? firstUnapproved.si_no : items[0]?.si_no || 1,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/sessions/:id/validation/:siNo", resolveUser, requireSessionPermission("validate"), async (req, res) => {
  try {
    const sessionId = parsePositiveIntId(req.params.id);
    const siNo = parsePositiveIntId(req.params.siNo);
    if (!sessionId || !siNo) {
      return res.status(400).json({ error: "Invalid SI number" });
    }
    const existing = await db.getSessionSiItem(sessionId, siNo);
    if (!existing) {
      return res.status(404).json({ error: `SI.No ${siNo} not found in this session` });
    }
    if (!Array.isArray(req.body?.rows)) {
      return res.status(400).json({ error: "rows array is required" });
    }
    if (req.body.rows.length > 500) {
      return res.status(400).json({ error: "Maximum 500 bet rows allowed per SI" });
    }

    const confirmNa = Boolean(req.body.confirmNa);
    const cleanRows = [];
    for (let i = 0; i < req.body.rows.length; i++) {
      const r = req.body.rows[i] || {};
      const board = safeStr(r.board).trim();
      const no = safeStr(r.no).trim();
      const isNa = board.toLowerCase() === "na" || no.toLowerCase() === "na";
      if (isNa) {
        if (!confirmNa) {
          return res.status(400).json({
            code: "NA_CONFIRM_REQUIRED",
            error: `Row ${i + 1} contains 'Na'. Edit or delete the row, or confirm skipping 'Na'.`,
          });
        }
        if (board.length > 16 || no.length > 32) {
          return res.status(400).json({ error: `Row ${i + 1}: invalid 'Na' field length` });
        }
        const naPrice = vbaVal(r.price);
        const naSet = vbaVal(r.set);
        if (
          naPrice < 0 ||
          naSet < 0 ||
          naPrice > 1000000 ||
          naSet > 1000000 ||
          safeStr(r.price).trim().startsWith("-") ||
          safeStr(r.set).trim().startsWith("-")
        ) {
          return res.status(400).json({ error: `Row ${i + 1}: price and set cannot be negative or out of bounds` });
        }
        cleanRows.push({ board, no, price: naPrice, set: naSet });
        continue;
      }
      if (!VALID_BOARDS.includes(board)) {
        return res.status(400).json({ error: `Row ${i + 1}: invalid board '${board}'` });
      }
      const expDigits = EXPECTED_DIGITS_BY_BOARD[board];
      if (!/^\d+$/.test(no) || no.length !== expDigits) {
        return res.status(400).json({
          error: `Row ${i + 1}: board '${board}' requires a ${expDigits}-digit number (got '${no}')`,
        });
      }
      const price = vbaVal(r.price);
      const set = vbaVal(r.set);
      if (price <= 0 || set <= 0 || price > 1000000 || set > 1000000) {
        return res.status(400).json({
          error: `Row ${i + 1}: price and set must be positive numbers (max 1,000,000)`,
        });
      }
      cleanRows.push({ board, no, price, set });
    }

    // Accuracy % depends on this: an SI is "edited" only if the approved rows differ from the bot's rows.
    const wasEdited = buildEditedJsonString(cleanRows) !== buildEditedJsonString(existing.raw_rows);

    const result = await db.approveSessionSiItem(sessionId, siNo, {
      approvedRows: cleanRows,
      wasEdited,
      approvedBy: actorLabel(req.user),
      guardReprice: req.body.confirmReprice === false,
    });
    if (!result) {
      return res.status(404).json({ error: `SI.No ${siNo} not found in this session` });
    }
    notifyOrg(req.user.orgId);
    const { excel_path, bill_image_path, model_excel_path, validated_excel_path, ai_job_id, ...sessionRest } =
      result.session || {};
    res.json({
      success: true,
      item: result.item,
      session: {
        ...sessionRest,
        excel_path: Boolean(excel_path),
        has_excel: Boolean(excel_path),
        has_bill: Boolean(bill_image_path),
        has_model_excel: Boolean(model_excel_path || sessionRest.model_uploaded_at),
      },
    });
  } catch (err) {
    if (err.reprice) return res.status(409).json({ code: "REPRICE_CONFIRM_REQUIRED", error: err.message });
    res.status(500).json({ error: err.message });
  }
});

/** The bill of one session, priced with the rates it was generated with. */
async function computeSessionBill(session) {
  const [siItems, rates] = await Promise.all([
    db.getSessionSiItems(session.id),
    db.getSessionRateConfig(session),
  ]);
  const flatRows = siItems.filter((it) => it.is_approved).flatMap((it) => it.approved_rows || []);
  return {
    report: calculateKlReport(flatRows, session.slot_result || "", rates.config),
    ratesOutdated: rates.outdated,
    skippedRows: rateCfg.findOutOfRangeRows(flatRows, rates.config).length,
  };
}

/** All validated bills of one group on one day, with a grand total. */
app.get("/api/groups/:code/daily-bill", resolveUser, requirePermission("final_bill"), async (req, res) => {
  try {
    const code = String(req.params.code || "").trim().toUpperCase();
    const date = resolveDateParam(req.query.date);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const usable = code && code.length <= 50 && !code.includes("\0");
    if (!usable || !(await userCanAccessGroup(req.user, code))) {
      return req.user.role === "admin" ? res.status(404).json({ error: "Group not found" }) : res.status(403).json({ error: "Forbidden" });
    }
    const sessions = await db.getSessionsForGroupAndDate(code, date);
    const done = sessions.filter(hasFinalBill);
    if (!done.length) {
      return res.status(404).json({ code: "NO_VALIDATED_BILLS", error: "No validated bills for this day yet" });
    }
    const bills = await Promise.all(done.map(async (s) => ({ sessionId: s.id, slot: s.slot, ...(await computeSessionBill(s)) })));
    const pending = sessions
      .filter((s) => !hasFinalBill(s))
      .map((s) => ({ sessionId: s.id, slot: s.slot }))
      .sort(compareSlots)
      .map((s) => s.slot);
    res.json({
      groupCode: done[0].group_code,
      date,
      ...buildDailyReport(bills),
      pending,
      skippedRows: bills.reduce((n, b) => n + b.skippedRows, 0),
      ratesOutdated: bills.some((b) => b.ratesOutdated) && (await userCan(req.user, "validate")),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/sessions/:id/final-bill", resolveUser, requirePermission("final_bill"), async (req, res) => {
  try {
    const sessionId = parsePositiveIntId(req.params.id);
    if (!sessionId) return res.status(400).json({ error: "Invalid session" });
    const session = await db.getSessionById(sessionId);
    if (!session) return res.status(404).json({ error: "Session not found" });
    if (!(await assertGroupAccess(req, res, session.group_code))) return;

    const hasModel = Boolean(session.model_excel_path || session.model_uploaded_at);
    if (!hasModel) {
      return res.status(404).json({
        code: "NO_MODEL_EXCEL",
        error: "Model Excel has not been uploaded for this session yet",
        hasFallbackImage: Boolean(session.bill_image_path) && (await userCan(req.user, "bill_view")),
      });
    }

    const totalSi = Number(session.total_si) || 0;
    const approvedSi = Number(session.approved_si) || 0;
    const isValidated = Boolean(session.validated_at) || approvedSi === totalSi;
    const allowPreview = req.query.preview === "1" && (await userCan(req.user, "validate"));
    if (!isValidated && !allowPreview) {
      return res.status(409).json({
        code: "VALIDATION_INCOMPLETE",
        error: `Validation in progress (${approvedSi}/${totalSi} SIs approved)`,
        approvedSi,
        totalSi,
      });
    }

    const { report, ratesOutdated, skippedRows } = await computeSessionBill(session);
    res.json({
      sessionId: session.id,
      groupCode: session.group_code,
      date: dateOnlyText(session.session_date),
      slot: session.slot,
      totalSi,
      approvedSi,
      editedSi: Number(session.edited_si) || 0,
      isValidated,
      isPreview: !isValidated,
      result4d: report.result4d,
      hasResult: report.hasResult,
      report,
      ratesOutdated: ratesOutdated && (await userCan(req.user, "validate")),
      skippedRows,
      hasFallbackImage: Boolean(session.bill_image_path) && (await userCan(req.user, "bill_view")),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/sessions/:id/validated-excel", resolveUser, requirePermission("validated_excel"), async (req, res) => {
  try {
    const sessionId = parsePositiveIntId(req.params.id);
    if (!sessionId) return res.status(400).json({ error: "Invalid session" });
    const session = await db.getSessionById(sessionId);
    if (!session || !session.model_excel_path || !fs.existsSync(session.model_excel_path)) {
      return res.status(404).json({ error: "Model Excel file not found" });
    }
    if (!(await assertGroupAccess(req, res, session.group_code))) return;
    const validationComplete =
      Boolean(session.validated_at) ||
      (Number(session.approved_si) || 0) === (Number(session.total_si) || 0);
    if (!validationComplete && !(await userCan(req.user, "validate"))) {
      return res.status(409).json({ code: "VALIDATION_INCOMPLETE", error: "Validation is not complete yet" });
    }

    const isXlsx = path.extname(session.model_excel_path || "").toLowerCase() === ".xlsx";
    const outExt = isXlsx ? ".xlsx" : ".xlsm";
    const outMime = isXlsx ? XLSX_MIME : XLSM_MIME;
    const sessionDate = dateOnlyText(session.session_date);
    const outName = `${session.id}_${session.group_code}_${sessionDate}_${session.slot}_VALIDATED${outExt}`
      .replace(/[^\w.-]+/g, "_");

    if (session.validated_excel_path && fs.existsSync(session.validated_excel_path)) {
      res.setHeader("Content-Type", outMime);
      res.setHeader("Content-Disposition", `attachment; filename="${outName}"`);
      return res.sendFile(path.resolve(session.validated_excel_path));
    }

    const [siItems, rates] = await Promise.all([
      db.getSessionSiItems(session.id),
      db.getSessionRateConfig(session),
    ]);
    const rateConfig = rates.config;
    const flatRows = siItems
      .filter((it) => it.is_approved)
      .flatMap((it) => it.approved_rows || []);
    const report = calculateKlReport(flatRows, session.slot_result || "", rateConfig);

    const srcBuf = fs.readFileSync(session.model_excel_path);
    const outBuf = await buildValidatedWorkbook(srcBuf, {
      groupCode: session.group_code,
      resultRaw: session.slot_result || "",
      siItems,
      report,
    });

    const isValidated =
      Boolean(session.validated_at) ||
      (Number(session.approved_si) || 0) === (Number(session.total_si) || 0);
    if (isValidated) {
      // Re-check fresh session state before writing cache so concurrent slot-result/rate/SI edits cannot be poisoned
      const freshSession = await db.getSessionById(session.id);
      if (
        freshSession &&
        freshSession.model_excel_path === session.model_excel_path &&
        (freshSession.slot_result || "") === (session.slot_result || "") &&
        rateCfg.sameConfig((await db.getSessionRateConfig(freshSession)).config, rateConfig)
      ) {
        ensureValidatedExcelsDir();
        const cachePath = path.join(VALIDATED_EXCELS_DIR, `validated_${session.id}${outExt}`);
        const tmpPath = path.join(
          VALIDATED_EXCELS_DIR,
          `validated_${session.id}_${crypto.randomUUID()}${outExt}.tmp`
        );
        fs.writeFileSync(tmpPath, outBuf);
        fs.renameSync(tmpPath, cachePath);
        await db.setSessionValidatedExcelPath(session.id, cachePath);
      }
    }

    res.setHeader("Content-Type", outMime);
    res.setHeader("Content-Disposition", `attachment; filename="${outName}"`);
    res.send(outBuf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/slot-results", resolveUser, async (req, res) => {
  try {
    const date = resolveDateParam(req.query.date);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const results = await db.getSlotResultsForDate(req.user.orgId, date);
    res.json({ date, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/slot-results", resolveUser, requirePermission("slot_results"), async (req, res) => {
  try {
    const date = resolveDateParam(req.body?.date);
    const slot = safeStr(req.body?.slot).trim().toUpperCase();
    const result4d = extractResult4D(safeStr(req.body?.result));
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    if (!slot || slot.length > 20) return res.status(400).json({ error: "Slot is required (e.g. 1PM, 8PM)" });
    if (!result4d) {
      return res.status(400).json({ error: "Result must end with 4 digits (e.g. 1997 or 0428)" });
    }
    const row = await db.upsertSlotResult(req.user.orgId, date, slot, result4d, actorLabel(req.user));
    notifyOrg(req.user.orgId);
    res.json({ success: true, slotResult: row });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/slot-results", resolveUser, requirePermission("slot_results"), async (req, res) => {
  try {
    const rawDate = req.query.date !== undefined ? req.query.date : req.body?.date;
    const rawSlot = req.query.slot !== undefined ? req.query.slot : req.body?.slot;
    const date = resolveDateParam(rawDate, null);
    const slot = typeof rawSlot === "string" ? rawSlot.trim().toUpperCase() : "";
    if (!date || !slot) {
      return res.status(400).json({ error: "date and slot are required" });
    }
    await db.deleteSlotResult(req.user.orgId, date, slot);
    notifyOrg(req.user.orgId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/reports/kl-summary", resolveUser, requireAdmin, async (req, res) => {
  try {
    const rawFrom = req.query.from !== undefined ? req.query.from : req.query.date;
    const fromDate = resolveDateParam(rawFrom);
    const toDate = req.query.to !== undefined ? resolveDateParam(req.query.to, null) : fromDate;
    const groupCode = typeof req.query.group === "string" && req.query.group.trim()
      ? req.query.group.trim().toUpperCase()
      : null;
    const slot = typeof req.query.slot === "string" && req.query.slot.trim()
      ? req.query.slot.trim().toUpperCase()
      : null;
    const format = typeof req.query.format === "string" ? req.query.format.trim().toLowerCase() : "json";

    if (!fromDate || !toDate) {
      return res.status(400).json({ error: "Invalid from/to date (YYYY-MM-DD)" });
    }

    if (format === "edited-jsonl") {
      const editedItems = await db.getEditedSiItemsInRange(req.user.orgId, {
        fromDate,
        toDate,
        groupCode,
        slot,
      });
      const jsonl = editedItems
        .map((it) =>
          JSON.stringify({
            instruction: "Extract lottery betting entries (board, no, price, set) as JSON.",
            session_id: it.session_id,
            group_code: it.group_code,
            date: it.session_date,
            slot: it.slot,
            si_no: it.si_no,
            input: it.input_text,
            raw_rows: it.raw_rows,
            edited_rows: it.approved_rows || [],
          })
        )
        .join("\n");
      const fname = `Edited_Output_${fromDate}_to_${toDate}.jsonl`;
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
      return res.send(jsonl ? `${jsonl}\n` : "");
    }

    const [sessions, rateRows] = await Promise.all([
      db.getOrgSessionsInRange(req.user.orgId, { fromDate, toDate, groupCode, slot }),
      db.listRateConfigs(req.user.orgId),
    ]);

    const defaultRateRow = rateRows.find((r) => r.group_code === null);
    const orgRateCfg = defaultRateRow
      ? { rates: defaultRateRow.rates, prizes: defaultRateRow.prizes }
      : DEFAULT_RATE_CONFIG;
    const groupRateMap = new Map(
      rateRows
        .filter((r) => r.group_code !== null)
        .map((r) => [r.group_code, { rates: r.rates, prizes: r.prizes }])
    );

    const modelSessions = sessions.filter((s) => Boolean(s.model_excel_path || s.model_uploaded_at));
    const modelIds = modelSessions.map((s) => s.id);
    const [approvedBySid, frozenBySid] = await Promise.all([
      db.getApprovedRowsBySessionIds(modelIds),
      db.getRateSnapshotsBySessionIds(modelIds),
    ]);

    const sessionReports = modelSessions.map((s) => {
      const totalSi = Number(s.total_si) || 0;
      const approvedSi = Number(s.approved_si) || 0;
      const isValidated = Boolean(s.validated_at) || approvedSi === totalSi;
      const cfg = frozenBySid.get(s.id) || groupRateMap.get(s.group_code) || orgRateCfg;
      const rows = approvedBySid.get(s.id) || [];
      const report = calculateKlReport(rows, s.slot_result || "", cfg);
      return {
        sessionId: s.id,
        date: s.date_str || dateOnlyText(s.session_date),
        slot: s.slot,
        groupCode: s.group_code,
        groupName: s.group_code,
        result4d: report.result4d || s.slot_result || "",
        totalSi,
        approvedSi,
        editedSi: Number(s.edited_si) || 0,
        status: isValidated ? "validated" : "in_progress",
        report,
      };
    });

    const summary = aggregateKlReports(sessionReports);

    if (format === "xlsx") {
      const xlsxBuf = buildKlSummaryWorkbook(summary);
      const fname = `KL_Summary_${fromDate}_to_${toDate}.xlsx`;
      res.setHeader("Content-Type", XLSX_MIME);
      res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
      return res.send(xlsxBuf);
    }

    res.json({ from: fromDate, to: toDate, ...summary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/settings/rates", resolveUser, requireAdmin, async (req, res) => {
  try {
    const rows = await db.listRateConfigs(req.user.orgId);
    const def = rows.find((r) => r.group_code === null);
    res.json({
      defaultConfig: def
        ? { rates: def.rates, prizes: def.prizes, updated_by: def.updated_by, updated_at: def.updated_at }
        : DEFAULT_RATE_CONFIG,
      groupOverrides: rows.filter((r) => r.group_code !== null),
      ticketKeys: TICKET_KEYS,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function sendWriteError(res, err) {
  if (err.code === "23503") return res.status(404).json({ error: "That item no longer exists" });
  res.status(err.status || 500).json({ error: err.message });
}

function hasRateFields(body) {
  const count = (o) => (rateCfg.isObj(o) ? Object.keys(o).length : 0);
  return count(body.rates) > 0 || (rateCfg.isObj(body.prizes) && Object.values(body.prizes).some((b) => count(b) > 0));
}

app.put("/api/settings/rates", resolveUser, requireAdmin, async (req, res) => {
  try {
    const body = req.body ?? {};
    if (!rateCfg.isObj(body)) return res.status(400).json({ error: "Invalid request body" });
    if (body.groupCode != null && typeof body.groupCode !== "string") {
      return res.status(400).json({ error: "Invalid group code" });
    }
    const groupCode = body.groupCode ? body.groupCode.trim().toUpperCase() : null;
    if (groupCode && (groupCode.includes("\0") || !(await db.groupInOrg(groupCode, req.user.orgId)))) {
      return res.status(404).json({ error: "Group not found in your organization" });
    }
    const { row } = await db.patchRateConfig(req.user.orgId, groupCode, body, actorLabel(req.user));
    notifyOrg(req.user.orgId);
    res.json({ success: true, config: row });
  } catch (err) {
    sendWriteError(res, err);
  }
});

// Per-group rates: admins, or staff with edit_group_rates on their assigned groups.
async function requireGroupRatesAccess(req, res, next) {
  try {
    if (!(await userCan(req.user, "edit_group_rates"))) return permissionDenied(res, "edit_group_rates");
    const code = String(req.params.code || "").trim().toUpperCase();
    const isAdmin = req.user.role === "admin";
    const usable = code && code.length <= 50 && !code.includes("\0");
    if (!usable || !(await userCanAccessGroup(req.user, code)) || !(await db.groupInOrg(code, req.user.orgId))) {
      return isAdmin ? res.status(404).json({ error: "Group not found" }) : res.status(403).json({ error: "Forbidden" });
    }
    req.ratesGroup = code;
    next();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

app.get("/api/groups/:code/rates", resolveUser, requireGroupRatesAccess, async (req, res) => {
  try {
    res.json(await db.getGroupRateView(req.user.orgId, req.ratesGroup));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/groups/:code/rates", resolveUser, requireGroupRatesAccess, async (req, res) => {
  try {
    const body = req.body;
    if (!rateCfg.isObj(body)) return res.status(400).json({ error: "Invalid request body" });
    const shape = rateCfg.applyPatch({}, body, { allowClear: true });
    if (shape.error) return res.status(400).json({ error: shape.error });
    if (!hasRateFields(body)) return res.status(400).json({ error: "No changes to save" });
    const { view } = await db.patchRateConfig(req.user.orgId, req.ratesGroup, body, actorLabel(req.user));
    notifyOrg(req.user.orgId);
    res.json({ success: true, ...view });
  } catch (err) {
    sendWriteError(res, err);
  }
});

app.delete("/api/groups/:code/rates", resolveUser, requireGroupRatesAccess, async (req, res) => {
  try {
    const view = await db.deleteGroupRateConfig(req.user.orgId, req.ratesGroup);
    notifyOrg(req.user.orgId);
    res.json({ success: true, ...view });
  } catch (err) {
    sendWriteError(res, err);
  }
});

app.delete("/api/settings/rates/:groupCode", resolveUser, requireAdmin, async (req, res) => {
  try {
    const code = String(req.params.groupCode || "").trim().toUpperCase();
    if (!code || code.includes("\0") || !(await db.groupInOrg(code, req.user.orgId))) {
      return res.status(404).json({ error: "Group not found in your organization" });
    }
    await db.deleteGroupRateConfig(req.user.orgId, code);
    notifyOrg(req.user.orgId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/dashboard/groups/:code/stats", resolveUser, async (req, res) => {
  try {
    const code = String(req.params.code || "")
      .trim()
      .toUpperCase();
    if (!code) return res.status(400).json({ error: "Invalid group code" });
    const group = await db.getGroup(code);
    if (!group) return res.status(404).json({ error: "Group not found" });
    if (!(await assertGroupAccess(req, res, code))) return;
    const date = resolveDateParam(req.query.date);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const stats = await db.getGroupStats(code, date);
    res.json({ ...stats, times: group.times || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/dashboard/stats", resolveUser, async (req, res) => {
  try {
    const stats = await statsForUser(req.user, today());
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/dashboard/analytics", resolveUser, async (req, res) => {
  try {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    const date = resolveDateParam(req.query.date);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const scope = scopeOptsForUser(req.user);
    const [byGroup, series, groups, sessions] = await Promise.all([
      db.getMessagesByGroup(date, scope),
      db.getDashboardSeries(days, scope),
      groupsForUser(req.user),
      sessionsForUser(req.user, date),
    ]);
    const todayStr = today();
    const nowHour = date === todayStr ? hourInTimeZone(DEFAULT_TZ) : date < todayStr ? 24 : -1;
    const nowMinute = date === todayStr ? minuteInTimeZone(DEFAULT_TZ) : 0;
    const slotProgress = buildSlotProgress(groups, sessions, { nowHour, nowMinute });
    const slotGrid = buildSlotGrid(groups, sessions, { nowHour, nowMinute });
    res.json({ byGroup, series, slotProgress, slotGrid, nowHour, date });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/download/:sessionId", resolveUser, requirePermission("excel_download"), async (req, res) => {
  try {
    const sid = parsePositiveIntId(req.params.sessionId);
    if (!sid) return res.status(400).json({ error: "Invalid session id" });
    const session = await db.getSessionById(sid);
    if (!session || !session.excel_path || !fs.existsSync(session.excel_path)) {
      return res.status(404).json({ error: "File not found" });
    }
    if (!(await assertGroupAccess(req, res, session.group_code))) return;
    res.download(session.excel_path);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- REPORT: GROUP SESSIONS ----------------
app.get("/api/report/group/:code", resolveUser, requirePermission("excel_download"), async (req, res) => {
  try {
    const group = await db.getGroup(req.params.code);
    if (!group) return res.status(404).json({ error: "Group not found" });
    if (!(await assertGroupAccess(req, res, req.params.code))) return;

    const sessions = await db.getSessionsByGroup(req.params.code);

    const data = sessions.map((s) => ({
      "Session ID": s.id,
      "Date": s.session_date,
      "Slot": s.slot,
      "Status": s.status.replace("_", " "),
      "Messages": s.message_count,
      "Owner Phone": s.owner_phone,
      "Created At": s.created_at ? new Date(s.created_at).toLocaleString() : "-",
      "Ended At": s.ended_at ? new Date(s.ended_at).toLocaleString() : "-",
      "Excel Available": s.excel_path && fs.existsSync(s.excel_path) ? "Yes" : "No",
    }));

    if (data.length === 0) {
      data.push({ "Session ID": "-", "Date": "-", "Slot": "-", "Status": "No sessions yet", "Messages": 0, "Owner Phone": "-", "Created At": "-", "Ended At": "-", "Excel Available": "-" });
    }

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    XLSX.utils.book_append_sheet(wb, ws, "Group Report");

    const fileName = `report_group_${group.code}_${today()}.xlsx`.replace(/[^\w.-]+/g, "_");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    res.setHeader("Content-Type", XLSX_MIME);
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- REPORT: MASTER DATE REPORT ----------------
app.get("/api/report/date/:date", resolveUser, requirePermission("excel_download"), async (req, res) => {
  try {
    const date = resolveDateParam(req.params.date, null);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const sessions = await db.getSessionsByDate(date, req.user.orgId);
    const groups = await groupsForUser(req.user);

    // Build a map of sessions by group
    const sessionMap = {};
    sessions.forEach((s) => {
      if (!sessionMap[s.group_code]) sessionMap[s.group_code] = [];
      sessionMap[s.group_code].push(s);
    });

    // One Excel row per session (idle groups still get one idle row)
    const data = flattenMasterReportRows(groups, sessionMap).map((row) => {
      const s = row.session;
      if (!s) {
        return {
          "Group Code": row.group_code,
          "Time Slots": Array.isArray(row.times) ? row.times.join(", ") : row.times,
          "Session ID": "-",
          Slot: "-",
          Status: "idle",
          Messages: 0,
          "Owner Phone": "-",
          "Created At": "-",
          "Ended At": "-",
          "Excel Available": "No",
        };
      }
      return {
        "Group Code": row.group_code,
        "Time Slots": Array.isArray(row.times) ? row.times.join(", ") : row.times,
        "Session ID": s.id,
        Slot: s.slot,
        Status: String(s.status || "").replace("_", " "),
        Messages: s.message_count,
        "Owner Phone": s.owner_phone,
        "Created At": s.created_at ? new Date(s.created_at).toLocaleString() : "-",
        "Ended At": s.ended_at ? new Date(s.ended_at).toLocaleString() : "-",
        "Excel Available": s.excel_path && fs.existsSync(s.excel_path) ? "Yes" : "No",
      };
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    XLSX.utils.book_append_sheet(wb, ws, "Master Report");

    const fileName = `report_master_${date}.xlsx`;
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    res.setHeader("Content-Type", XLSX_MIME);
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- API: RAW SESSIONS (for history tab) ----------------
app.get("/api/sessions/raw", resolveUser, async (req, res) => {
  try {
    const date = resolveDateParam(req.query.date);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const sessions = await sessionsForUser(req.user, date);
    const sanitized = sessions.map(
      ({ excel_path, bill_image_path, model_excel_path, validated_excel_path, ai_job_id, ...rest }) => ({
        ...rest,
        session_date: dateOnlyText(rest.session_date),
        excel_path: Boolean(excel_path),
        has_excel: Boolean(excel_path),
        has_bill: Boolean(bill_image_path),
        has_model_excel: Boolean(model_excel_path || rest.model_uploaded_at),
        ai_status: rest.ai_status || null,
        ai_error: rest.ai_error || null,
        is_validated:
          Boolean(rest.validated_at) ||
          (Boolean(model_excel_path || rest.model_uploaded_at) &&
            (Number(rest.approved_si) || 0) === (Number(rest.total_si) || 0)),
      })
    );
    res.json(sanitized);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- API: SETTINGS ----------------
function unlinkQuietly(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

app.post("/api/settings/reset", resolveUser, requireAdmin, async (req, res) => {
  try {
    const orgId = req.user.orgId;
    const sessionFiles = await db.getOrgSessionFiles(orgId);
    for (const s of sessionFiles) {
      unlinkQuietly(s.bill_image_path);
      unlinkQuietly(s.excel_path);
      unlinkQuietly(s.model_excel_path);
      unlinkQuietly(s.validated_excel_path);
      unlinkQuietly(path.join(VALIDATED_EXCELS_DIR, `validated_${s.id}.xlsm`));
      unlinkQuietly(path.join(VALIDATED_EXCELS_DIR, `validated_${s.id}.xlsx`));
    }

    await db.resetOrgData(orgId);
    groupOrgCache.clear();

    if (!req.user.impersonating && req.user.tenantAdminId) {
      await db.updateTenantAdmin(req.user.tenantAdminId, { sessionToken: null });
    }

    notifyOrg(req.user.orgId);
    res.json({ success: true, message: "Application reset successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function tenantAdminForRequest(req) {
  if (req.user.tenantAdminId) {
    const admin = await db.getTenantAdminBySessionToken(
      String(req.headers["x-auth-token"] || req.query.token || "")
    );
    if (admin) return admin;
  }
  return db.getPrimaryTenantAdmin(req.user.orgId);
}

app.get("/api/settings/identity", resolveUser, requireAdmin, async (req, res) => {
  try {
    const admin = await tenantAdminForRequest(req);
    res.json({
      username: admin?.username || "",
      phone: canonicalPhone(admin?.phone || "") || "",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/settings/identity", resolveUser, requireAdmin, denyImpersonation, async (req, res) => {
  try {
    const username = normalizeUsername(req.body?.username);
    const phoneRaw = String(req.body?.phone || "").trim();
    const phone = phoneRaw ? canonicalPhone(phoneRaw) : "";
    if (!isValidUsername(username)) {
      return res.status(400).json({ error: "Username must be 3-32 letters, numbers, dot or underscore" });
    }
    if (await db.getAgentByUsername(username)) {
      return res.status(400).json({ error: "Username already used by an agent" });
    }
    if (await db.getManagerByUsername(username)) {
      return res.status(400).json({ error: "Username already used by a manager" });
    }
    const other = await db.getTenantAdminByUsername(username);
    if (other && other.id !== req.user.tenantAdminId) {
      return res.status(400).json({ error: "Username already exists" });
    }
    if (phoneRaw && (!phone || phone.length < 10)) {
      return res.status(400).json({ error: "Enter a valid phone number, or leave it blank" });
    }
    if (phone) {
      if (await db.getAgentByPhoneDigits(phone)) {
        return res.status(400).json({ error: "Phone number already used by an agent" });
      }
      if (await db.getManagerByPhoneDigits(phone)) {
        return res.status(400).json({ error: "Phone number already used by a manager" });
      }
      const otherAdminPhone = await db.getTenantAdminByPhoneDigits(phone);
      if (otherAdminPhone && otherAdminPhone.id !== req.user.tenantAdminId) {
        return res.status(400).json({ error: "Phone number already in use" });
      }
    }
    await db.updateTenantAdmin(req.user.tenantAdminId, { username, phone });
    res.json({ success: true, username, phone });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/settings/password", resolveUser, requireAdmin, denyImpersonation, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== "string" || typeof newPassword !== "string") {
      return res.status(400).json({ error: "Current password and new password are required" });
    }
    const admin = await tenantAdminForRequest(req);

    if (!admin || !verifyPassword(currentPassword, admin.password_hash)) {
      return res.status(400).json({ error: "Current password is incorrect" });
    }

    if (newPassword.length < 4 || newPassword.length > 256) {
      return res.status(400).json({ error: "New password must be at least 4 characters" });
    }

    const sessionToken = createSessionToken();
    await db.updateTenantAdmin(admin.id, {
      passwordHash: hashPassword(newPassword),
      sessionToken,
    });
    res.json({ success: true, token: sessionToken });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/org/plan", resolveUser, requireAdmin, async (req, res) => {
  try {
    const org = await db.getOrganization(req.user.orgId);
    const usage = await db.getOrgUsage(req.user.orgId);
    const limit = org?.message_limit ?? null;
    res.json({
      org: { id: org.id, name: org.name, status: org.status },
      plan: org.plan_id
        ? {
            id: org.plan_id,
            name: org.plan_name,
            price_monthly: Number(org.price_monthly),
            currency: org.currency,
            message_limit: org.message_limit,
            max_groups: org.max_groups,
            max_agents: org.max_agents,
          }
        : null,
      usage,
      over_limit: limit != null && usage.messages_month > limit,
      near_limit: limit != null && usage.messages_month >= limit * 0.8,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function parseflowWalletForOrg(orgId, apiKey, { refresh = false } = {}) {
  const cached = parseflowWalletCache.get(orgId);
  if (!refresh && cached && cached.apiKey === apiKey && Date.now() - cached.at < PARSEFLOW_WALLET_TTL_MS) {
    return cached.result;
  }
  const result = await parseflow.getWallet(apiKey);
  if (result.ok) parseflowWalletCache.set(orgId, { at: Date.now(), apiKey, result });
  else parseflowWalletCache.delete(orgId);
  return result;
}

const PARSEFLOW_SCOPE_HELP = "This ParseFlow API key needs both the 'wallet:read' and 'process:text' scopes.";

async function creditStateForOrg(orgId, { refresh = false } = {}) {
  const [integration, saved] = await Promise.all([db.getParseflowIntegration(orgId), db.getCreditAlertLimits(orgId)]);
  const limits = saved ?? DEFAULT_ALERT_LIMITS;
  const result = integration ? await parseflowWalletForOrg(orgId, integration.apiKey, { refresh }) : null;
  let wallet = result?.ok ? result.wallet : null;
  let error = result && !result.ok ? { code: result.code, message: result.message } : null;
  const alert = creditAlert({ connected: Boolean(integration), wallet, error, canSpend: result?.canSpend, limits });
  if (wallet && result.canSpend === false) error = { code: "missing_scope", message: PARSEFLOW_SCOPE_HELP };
  if (wallet) {
    const low = alert?.level === "low" || alert?.level === "empty";
    wallet = { ...wallet, lowCreditAlert: low, lowCreditThreshold: alert?.limit ?? limits[0] ?? 0 };
  }
  return { integration, limits, wallet, error, alert: (await creditsEnforced(orgId)) ? alert : null };
}

app.get("/api/parseflow/summary", resolveUser, requireAdmin, async (req, res) => {
  try {
    const [state, plans] = await Promise.all([
      creditStateForOrg(req.user.orgId, { refresh: req.query.refresh === "1" }),
      parseflow.getPlans(),
    ]);
    const { integration } = state;
    res.json({
      connected: Boolean(integration),
      keyHint: integration ? maskParseflowKey(integration.apiKey) : null,
      connectedAt: integration?.connectedAt || null,
      wallet: state.wallet,
      walletError: state.error,
      alert: state.alert,
      alertLimits: state.limits,
      creditsPerMessage: parseflowConfig.creditsPerMessage,
      plans,
      consoleUrl: parseflowConfig.rechargeUrl,
      checkoutUrl: parseflowConfig.checkoutUrl,
      pricingUrl: parseflowConfig.pricingUrl,
    });
  } catch (err) {
    res.status(500).json({ error: "Could not load ParseFlow details" });
  }
});

// Staff who upload AI output learn only whether processing is blocked.
app.get("/api/parseflow/status", resolveUser, async (req, res) => {
  try {
    if (!(await userCan(req.user, "model_upload"))) return res.json({ alert: null });
    const { alert } = await creditStateForOrg(req.user.orgId);
    res.json({ alert: alert && alert.level !== "low" ? { level: alert.level } : null });
  } catch (err) {
    res.status(500).json({ error: "Could not load ParseFlow status" });
  }
});

app.put("/api/settings/parseflow/alerts", resolveUser, requireAdmin, denyImpersonation, async (req, res) => {
  try {
    const { limits, error } = parseAlertLimits(req.body?.limits);
    if (error) return res.status(400).json({ error });
    await db.setCreditAlertLimits(req.user.orgId, limits);
    notifyOrg(req.user.orgId);
    res.json({ alertLimits: limits });
  } catch (err) {
    res.status(500).json({ error: "Could not save the alert limits" });
  }
});

app.put("/api/settings/parseflow", resolveUser, requireAdmin, denyImpersonation, async (req, res) => {
  try {
    const apiKey = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
    if (!isValidParseflowKey(apiKey)) {
      return res.status(400).json({ error: "Paste a ParseFlow API key (starts with pf_live_ or pf_test_).", code: "invalid_key" });
    }
    const check = await parseflow.getWallet(apiKey);
    if (!check.ok) {
      const status = check.code === "invalid_key" || check.code === "missing_scope" ? 400 : 502;
      return res.status(status).json({ error: check.message, code: check.code });
    }
    if (check.canSpend === false) {
      return res.status(400).json({ error: PARSEFLOW_SCOPE_HELP, code: "missing_scope" });
    }
    await db.setParseflowApiKey(req.user.orgId, apiKey);
    parseflowWalletCache.set(req.user.orgId, { at: Date.now(), apiKey, result: check });
    notifyOrg(req.user.orgId);
    res.json({ connected: true, keyHint: maskParseflowKey(apiKey), wallet: check.wallet });
  } catch (err) {
    res.status(500).json({ error: "Could not save the ParseFlow connection" });
  }
});

app.delete("/api/settings/parseflow", resolveUser, requireAdmin, denyImpersonation, async (req, res) => {
  try {
    await db.clearParseflowApiKey(req.user.orgId);
    parseflowWalletCache.delete(req.user.orgId);
    notifyOrg(req.user.orgId);
    res.json({ connected: false });
  } catch (err) {
    res.status(500).json({ error: "Could not disconnect ParseFlow" });
  }
});

app.get("/api/settings/permissions", resolveUser, async (req, res) => {
  try {
    const permissions = await db.getRolePermissions(req.user.orgId);
    res.json({
      ...(req.user.role === "admin" ? { customRoles: await db.listCustomRoles(req.user.orgId) } : {}),
      managers_can_edit_groups:
        req.user.customRoleId != null ? userHasPermission(req.user, permissions, "edit_groups") : permissions.manager.edit_groups,
      permissions,
      defaults: defaultRolePermissions(),
      definitions: PERMISSIONS.map(({ key, label, agentLocked }) => ({
        key,
        label,
        agentLocked: Boolean(agentLocked),
      })),
      matrix: Object.fromEntries(
        PERMISSION_KEYS.map((k) => [
          k,
          { admin: true, manager: permissions.manager[k], agent: permissions.agent[k] },
        ])
      ),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/settings/permissions", resolveUser, requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    if (body.permissions === undefined && typeof body.managers_can_edit_groups === "boolean") {
      await db.setManagersCanEditGroups(req.user.orgId, body.managers_can_edit_groups);
      const permissions = await db.getRolePermissions(req.user.orgId);
      notifyOrg(req.user.orgId);
      return res.json({ success: true, managers_can_edit_groups: permissions.manager.edit_groups, permissions });
    }
    const { patch, error } = validatePermissionPatch(body.permissions);
    if (error) return res.status(400).json({ error });
    const permissions = await db.updateRolePermissions(req.user.orgId, patch);
    notifyOrg(req.user.orgId);
    res.json({ success: true, managers_can_edit_groups: permissions.manager.edit_groups, permissions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- API: CUSTOM ROLES (admin) ----------------
app.get("/api/roles", resolveUser, requireAdmin, async (req, res) => {
  try {
    res.json({ roles: await db.listCustomRoles(req.user.orgId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Returns { name, patch } or { error }. */
function parseRoleBody(body, { requireName }) {
  const b = rateCfg.isObj(body) ? body : {};
  const out = { name: null, patch: {} };
  if (requireName || b.name !== undefined) {
    const r = validateRoleName(b.name);
    if (r.error) return r;
    out.name = r.name;
  }
  if (b.permissions !== undefined) {
    const r = validateCustomPermissionPatch(b.permissions);
    if (r.error) return r;
    out.patch = r.patch;
  }
  if (!out.name && !Object.keys(out.patch).length) return { error: "Nothing to update" };
  return out;
}

app.post("/api/roles", resolveUser, requireAdmin, async (req, res) => {
  try {
    const { name, patch, error } = parseRoleBody(req.body, { requireName: true });
    if (error) return res.status(400).json({ error });
    const role = await db.createCustomRole(req.user.orgId, name, patch);
    notifyOrg(req.user.orgId);
    res.json({ success: true, role });
  } catch (err) {
    sendWriteError(res, err);
  }
});

app.patch("/api/roles/:id", resolveUser, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid role id" });
    const { name, patch, error } = parseRoleBody(req.body, { requireName: false });
    if (error) return res.status(400).json({ error });
    const role = await db.updateCustomRole(req.user.orgId, id, { name, patch });
    if (!role) return res.status(404).json({ error: "Role not found" });
    notifyOrg(req.user.orgId);
    res.json({ success: true, role });
  } catch (err) {
    sendWriteError(res, err);
  }
});

app.delete("/api/roles/:id", resolveUser, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid role id" });
    if (!(await db.deleteCustomRole(req.user.orgId, id))) return res.status(404).json({ error: "Role not found" });
    notifyOrg(req.user.orgId);
    res.json({ success: true });
  } catch (err) {
    sendWriteError(res, err);
  }
});

/** Resolves an optional roleId from a body. Returns { roleId } or { status, error }. */
async function resolveRoleId(orgId, raw) {
  if (raw === null || raw === undefined) return { roleId: null };
  const roleId = parsePositiveIntId(raw);
  if (!roleId) return { status: 400, error: "Invalid role id" };
  if (!(await db.getCustomRole(orgId, roleId))) return { status: 404, error: "Role not found" };
  return { roleId };
}

app.put("/api/managers/:id/role", resolveUser, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid manager id" });
    if (req.body?.roleId === undefined) return res.status(400).json({ error: "roleId is required (null for Manager)" });
    const r = await resolveRoleId(req.user.orgId, req.body.roleId);
    if (r.error) return res.status(r.status).json({ error: r.error });
    const manager = await db.setManagerRole(req.user.orgId, id, r.roleId);
    if (!manager) return res.status(404).json({ error: "Manager not found" });
    notifyOrg(req.user.orgId);
    res.json({ success: true, manager });
  } catch (err) {
    sendWriteError(res, err);
  }
});

// ---------------- API: AGENTS (admin) ----------------
app.get("/api/agents", resolveUser, async (req, res) => {
  try {
    if (req.user.role !== "admin" && req.user.role !== "manager") {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (req.user.customRoleId != null && !(await userCan(req.user, "edit_groups"))) {
      return permissionDenied(res, "edit_groups");
    }
    const agents = await db.listAgents(req.user.orgId);
    res.json(agents);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/agents/:id", resolveUser, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid agent id" });
    const date = resolveDateParam(req.query.date);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const agent = await db.getAgentById(id);
    if (!agent || agent.org_id !== req.user.orgId) {
      return res.status(404).json({ error: "Agent not found" });
    }
    const groups = await db.getGroupsForAgent(id);
    const summary = await db.getDashboardStatsForAgent(id, date);
    const groupDetails = [];
    for (const g of groups) {
      const stats = await db.getGroupStats(g.code, date);
      groupDetails.push({
        code: g.code,
        times: g.times || [],
        totalSessions: stats.totalSessions,
        activeSessions: stats.activeSessions,
        excelReady: stats.excelReady,
        totalMessages: stats.totalMessages,
      });
    }
    res.json({ agent, date, summary, groups: groupDetails });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/agents", resolveUser, requireAdmin, async (req, res) => {
  try {
    const { phone, password, username } = req.body || {};
    const digits = canonicalPhone(safeStr(phone)) || normalizePhoneDigits(safeStr(phone));
    const user = normalizeUsername(username);
    if (!digits || typeof password !== "string" || password.length < 4 || password.length > 256) {
      return res.status(400).json({ error: "Phone and password (min 4 chars) required" });
    }
    if (!user) {
      return res.status(400).json({ error: "Username is required" });
    }
    if (!isValidUsername(user)) {
      return res.status(400).json({ error: "Username must be 3-32 letters, numbers, dot or underscore" });
    }
    if (await db.getTenantAdminByUsername(user)) {
      return res.status(400).json({ error: "Username already used by admin" });
    }
    if (await db.getTenantAdminByPhoneDigits(digits)) {
      return res.status(400).json({ error: "Phone already used by admin" });
    }
    const existing = await db.getAgentByPhoneDigits(digits);
    if (existing) {
      return res.status(400).json({ error: "Agent phone already exists" });
    }
    const existingUser = await db.getAgentByUsername(user);
    if (existingUser) {
      return res.status(400).json({ error: "Username already exists" });
    }
    if (await db.getManagerByUsername(user)) {
      return res.status(400).json({ error: "Username already used by a manager" });
    }
    const hash = bcrypt.hashSync(password, 10);
    const row = await db.createAgent(digits, hash, user, req.user.orgId);
    notifyOrg(req.user.orgId);
    res.json({ success: true, agent: row });
  } catch (err) {
    if (String(err.message).includes("unique") || err.code === "23505") {
      const detail = String(err.constraint || err.message || "");
      if (detail.includes("username")) {
        return res.status(400).json({ error: "Username already exists" });
      }
      return res.status(400).json({ error: "Agent phone already exists" });
    }
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/agents/:id", resolveUser, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid agent id" });
    const agent = await db.getAgentById(id);
    if (!agent || agent.org_id !== req.user.orgId) {
      return res.status(404).json({ error: "Agent not found" });
    }
    await db.deleteAgent(agent.id);
    notifyOrg(req.user.orgId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/agents/:id/reset-password", resolveUser, requireAdmin, async (req, res) => {
  try {
    const { newPassword } = req.body || {};
    if (typeof newPassword !== "string" || newPassword.length < 4 || newPassword.length > 256) {
      return res.status(400).json({ error: "New password must be at least 4 characters" });
    }
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid agent id" });
    const agent = await db.getAgentById(id);
    if (!agent || agent.org_id !== req.user.orgId) {
      return res.status(404).json({ error: "Agent not found" });
    }
    const hash = bcrypt.hashSync(newPassword, 10);
    await db.updateAgentPassword(id, hash);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/agent/change-password", resolveUser, requireAgent, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (
      typeof currentPassword !== "string" ||
      typeof newPassword !== "string" ||
      !currentPassword ||
      newPassword.length < 4 ||
      newPassword.length > 256
    ) {
      return res.status(400).json({ error: "Invalid input" });
    }
    const full = await db.getAgentWithHash(req.user.agentId);
    if (!bcrypt.compareSync(currentPassword, full.password_hash)) {
      return res.status(400).json({ error: "Current password is incorrect" });
    }
    const hash = bcrypt.hashSync(newPassword, 10);
    await db.updateAgentPassword(req.user.agentId, hash);
    const sessionToken = crypto.randomBytes(32).toString("hex");
    await db.setAgentSessionToken(req.user.agentId, sessionToken);
    res.json({ success: true, token: sessionToken });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- API: MANAGERS (admin) ----------------
app.get("/api/managers", resolveUser, requireAdmin, async (req, res) => {
  try {
    const managers = await db.listManagers(req.user.orgId);
    res.json(managers);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/managers/:id", resolveUser, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid manager id" });
    const date = resolveDateParam(req.query.date);
    if (!date) return res.status(400).json({ error: "Invalid date (YYYY-MM-DD)" });
    const manager = await db.getManagerById(id);
    if (!manager || manager.org_id !== req.user.orgId) {
      return res.status(404).json({ error: "Manager not found" });
    }
    const groups = await db.getGroupsForManager(id);
    const summary = await db.getDashboardStatsForManager(id, date);
    const groupDetails = [];
    for (const g of groups) {
      const stats = await db.getGroupStats(g.code, date);
      groupDetails.push({
        code: g.code,
        times: g.times || [],
        totalSessions: stats.totalSessions,
        activeSessions: stats.activeSessions,
        excelReady: stats.excelReady,
        totalMessages: stats.totalMessages,
      });
    }
    res.json({ manager, date, summary, groups: groupDetails });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/managers", resolveUser, requireAdmin, async (req, res) => {
  try {
    const { phone, password, username } = req.body || {};
    const digits = canonicalPhone(safeStr(phone)) || normalizePhoneDigits(safeStr(phone));
    const user = normalizeUsername(username);
    if (!digits || typeof password !== "string" || password.length < 4 || password.length > 256) {
      return res.status(400).json({ error: "Phone and password (min 4 chars) required" });
    }
    if (!user) {
      return res.status(400).json({ error: "Username is required" });
    }
    if (!isValidUsername(user)) {
      return res.status(400).json({ error: "Username must be 3-32 letters, numbers, dot or underscore" });
    }
    if (await db.getTenantAdminByUsername(user)) {
      return res.status(400).json({ error: "Username already used by admin" });
    }
    if (await db.getTenantAdminByPhoneDigits(digits)) {
      return res.status(400).json({ error: "Phone already used by admin" });
    }
    if (await db.getAgentByUsername(user)) {
      return res.status(400).json({ error: "Username already used by an agent" });
    }
    const existing = await db.getManagerByPhoneDigits(digits);
    if (existing) {
      return res.status(400).json({ error: "Manager phone already exists" });
    }
    const existingUser = await db.getManagerByUsername(user);
    if (existingUser) {
      return res.status(400).json({ error: "Username already exists" });
    }
    const role = await resolveRoleId(req.user.orgId, req.body.roleId);
    if (role.error) return res.status(role.status).json({ error: role.error });
    const hash = bcrypt.hashSync(password, 10);
    const row = await db.createManager(digits, hash, user, req.user.orgId, role.roleId);
    notifyOrg(req.user.orgId);
    res.json({ success: true, manager: row });
  } catch (err) {
    if (err.code === "23503") return res.status(404).json({ error: "Role not found" });
    if (String(err.message).includes("unique") || err.code === "23505") {
      const detail = String(err.constraint || err.message || "");
      if (detail.includes("username")) {
        return res.status(400).json({ error: "Username already exists" });
      }
      return res.status(400).json({ error: "Manager phone already exists" });
    }
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/managers/:id", resolveUser, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid manager id" });
    const manager = await db.getManagerById(id);
    if (!manager || manager.org_id !== req.user.orgId) {
      return res.status(404).json({ error: "Manager not found" });
    }
    await db.deleteManager(manager.id);
    notifyOrg(req.user.orgId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/managers/:id/reset-password", resolveUser, requireAdmin, async (req, res) => {
  try {
    const { newPassword } = req.body || {};
    if (typeof newPassword !== "string" || newPassword.length < 4 || newPassword.length > 256) {
      return res.status(400).json({ error: "New password must be at least 4 characters" });
    }
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid manager id" });
    const manager = await db.getManagerById(id);
    if (!manager || manager.org_id !== req.user.orgId) {
      return res.status(404).json({ error: "Manager not found" });
    }
    const hash = bcrypt.hashSync(newPassword, 10);
    await db.updateManagerPassword(id, hash);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/manager/change-password", resolveUser, requireManager, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (
      typeof currentPassword !== "string" ||
      typeof newPassword !== "string" ||
      !currentPassword ||
      newPassword.length < 4 ||
      newPassword.length > 256
    ) {
      return res.status(400).json({ error: "Invalid input" });
    }
    const full = await db.getManagerWithHash(req.user.managerId);
    if (!bcrypt.compareSync(currentPassword, full.password_hash)) {
      return res.status(400).json({ error: "Current password is incorrect" });
    }
    const hash = bcrypt.hashSync(newPassword, 10);
    await db.updateManagerPassword(req.user.managerId, hash);
    const sessionToken = crypto.randomBytes(32).toString("hex");
    await db.setManagerSessionToken(req.user.managerId, sessionToken);
    res.json({ success: true, token: sessionToken });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- PUBLIC: PLANS ----------------
app.get("/api/plans", async (req, res) => {
  try {
    const plans = await db.listPlans({ publicOnly: true });
    res.json(
      plans.map((p) => ({
        id: p.id,
        name: p.name,
        price_monthly: p.price_monthly,
        currency: p.currency,
        message_limit: p.message_limit,
        max_groups: p.max_groups,
        max_agents: p.max_agents,
        features: p.features,
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- SUPER ADMIN ----------------
async function requireSuperAdmin(req, res, next) {
  const token = String(req.headers["x-superadmin-token"] || "");
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  const sa = await db.getSuperAdminBySessionToken(token);
  if (!sa) return res.status(401).json({ error: "Unauthorized" });
  req.superAdmin = sa;
  next();
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function nullableInt(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function planPayload(body = {}) {
  const out = {};
  if (body.name !== undefined) out.name = String(body.name).trim().slice(0, 80);
  if (body.price_monthly !== undefined) out.price_monthly = Math.max(0, Number(body.price_monthly) || 0);
  if (body.currency !== undefined) out.currency = String(body.currency || "INR").toUpperCase().slice(0, 8);
  for (const k of ["message_limit", "max_groups", "max_agents"]) {
    if (body[k] !== undefined) out[k] = nullableInt(body[k]);
  }
  if (body.features !== undefined) {
    out.features = Array.isArray(body.features)
      ? body.features.map((f) => String(f).trim()).filter(Boolean).join("\n")
      : String(body.features || "");
  }
  if (body.is_public !== undefined) out.is_public = Boolean(body.is_public);
  if (body.active !== undefined) out.active = Boolean(body.active);
  if (body.sort_order !== undefined) out.sort_order = Number(body.sort_order) || 0;
  return out;
}

app.post("/api/superadmin/login", async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const sa = await db.getSuperAdminByUsername(username);
    if (!sa || !verifyPassword(password, sa.password_hash)) {
      return res.status(401).json({ error: "Invalid credentials" });
    }
    const token = createSessionToken();
    await db.setSuperAdminSessionToken(sa.id, token);
    res.json({ success: true, token, username: sa.username });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/superadmin/logout", requireSuperAdmin, async (req, res) => {
  await db.setSuperAdminSessionToken(req.superAdmin.id, null);
  res.json({ success: true });
});

app.get("/api/superadmin/me", requireSuperAdmin, (req, res) => {
  res.json({ id: req.superAdmin.id, username: req.superAdmin.username });
});

app.post("/api/superadmin/password", requireSuperAdmin, async (req, res) => {
  try {
    const { currentPassword, newPassword, newUsername } = req.body || {};
    const sa = await db.getSuperAdminWithHash(req.superAdmin.id);
    if (!sa || !verifyPassword(currentPassword, sa.password_hash)) {
      return res.status(400).json({ error: "Current password is incorrect" });
    }
    if (!newPassword || String(newPassword).length < 6) {
      return res.status(400).json({ error: "New password must be at least 6 characters" });
    }
    let nextUsername = sa.username;
    if (newUsername !== undefined && String(newUsername).trim() !== "") {
      nextUsername = normalizeUsername(newUsername);
      if (!isValidUsername(nextUsername)) {
        return res
          .status(400)
          .json({ error: "Username must be 3-32 letters, numbers, dot or underscore" });
      }
      const other = await db.getSuperAdminByUsername(nextUsername);
      if (other && other.id !== sa.id) {
        return res.status(400).json({ error: "Username already exists" });
      }
    }
    const token = createSessionToken();
    await db.updateSuperAdminCredentials(sa.id, {
      username: nextUsername,
      passwordHash: hashPassword(String(newPassword)),
      sessionToken: token,
    });
    res.json({ success: true, token, username: nextUsername });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/superadmin/overview", requireSuperAdmin, async (req, res) => {
  try {
    const [overview, orgs, series] = await Promise.all([
      db.getPlatformOverview(),
      db.listOrganizationsWithUsage(),
      db.getDashboardSeries(Number(req.query.days) || 14, {}),
    ]);
    const overLimit = orgs.filter((o) => o.message_limit != null && o.messages_month > o.message_limit);
    res.json({ overview, orgs, series, over_limit_count: overLimit.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/superadmin/orgs", requireSuperAdmin, async (req, res) => {
  try {
    res.json(await db.listOrganizationsWithUsage());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/superadmin/orgs", requireSuperAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    const adminUsername = normalizeUsername(req.body?.adminUsername);
    const adminPassword = String(req.body?.adminPassword || "");
    const adminPhoneRaw = String(req.body?.adminPhone || "").trim();
    const planId = nullableInt(req.body?.planId);
    if (!name) return res.status(400).json({ error: "Organization name is required" });
    if (!isValidUsername(adminUsername)) {
      return res.status(400).json({ error: "Admin username must be 3-32 letters, numbers, dot or underscore" });
    }
    if (adminPassword.length < 4) {
      return res.status(400).json({ error: "Admin password must be at least 4 characters" });
    }
    if (await usernameTaken(adminUsername)) {
      return res.status(400).json({ error: "Username already exists" });
    }
    if (planId != null && !(await db.getPlan(planId))) {
      return res.status(400).json({ error: "Plan not found" });
    }
    let slug = slugify(req.body?.slug || name) || `org-${Date.now()}`;
    const existing = await db.listOrganizationsWithUsage();
    if (existing.some((o) => o.slug === slug)) slug = `${slug}-${Date.now().toString(36)}`;
    const org = await db.createOrganization({ name, slug, planId });
    const admin = await db.createTenantAdmin(
      org.id,
      adminUsername,
      adminPhoneRaw ? canonicalPhone(adminPhoneRaw) : "",
      hashPassword(adminPassword)
    );
    res.json({ success: true, org, admin });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/superadmin/orgs/:id", requireSuperAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid organization id" });
    const org = await db.getOrganization(id);
    if (!org) return res.status(404).json({ error: "Organization not found" });
    const patch = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return res.status(400).json({ error: "Name cannot be empty" });
      patch.name = name;
    }
    if (req.body?.status !== undefined) {
      if (!["active", "disabled"].includes(req.body.status)) {
        return res.status(400).json({ error: "Invalid status" });
      }
      patch.status = req.body.status;
    }
    if (req.body?.planId !== undefined) {
      const planId = nullableInt(req.body.planId);
      if (planId != null && !(await db.getPlan(planId))) {
        return res.status(400).json({ error: "Plan not found" });
      }
      patch.planId = planId;
    }
    const updated = await db.updateOrganization(id, patch);
    if (req.body?.adminPassword) {
      const pw = String(req.body.adminPassword);
      if (pw.length < 4) return res.status(400).json({ error: "Admin password must be at least 4 characters" });
      const admin = await db.getPrimaryTenantAdmin(id);
      if (admin) {
        await db.updateTenantAdmin(admin.id, { passwordHash: hashPassword(pw), sessionToken: null });
      }
    }
    if (patch.status === "disabled") io.in(`org:${id}`).disconnectSockets(true);
    else notifyOrg(id);
    res.json({ success: true, org: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/superadmin/orgs/:id", requireSuperAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid organization id" });
    if (id === db.DEFAULT_ORG_ID) {
      return res.status(400).json({ error: "The default organization cannot be deleted" });
    }
    const org = await db.getOrganization(id);
    if (!org) return res.status(404).json({ error: "Organization not found" });
    for (const s of await db.getOrgSessionFiles(id)) {
      unlinkQuietly(s.bill_image_path);
      unlinkQuietly(s.excel_path);
      unlinkQuietly(s.model_excel_path);
      unlinkQuietly(s.validated_excel_path);
      unlinkQuietly(path.join(VALIDATED_EXCELS_DIR, `validated_${s.id}.xlsm`));
      unlinkQuietly(path.join(VALIDATED_EXCELS_DIR, `validated_${s.id}.xlsx`));
    }
    await db.deleteOrganization(id);
    groupOrgCache.clear();
    parseflowWalletCache.delete(id);
    io.in(`org:${id}`).disconnectSockets(true);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/superadmin/orgs/:id/impersonate", requireSuperAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid organization id" });
    const org = await db.getOrganization(id);
    if (!org) return res.status(404).json({ error: "Organization not found" });
    const token = createSessionToken();
    await db.createImpersonationToken(token, id, req.superAdmin.id, 120);
    res.json({ success: true, token, orgId: id, orgName: org.name, role: "admin" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/impersonation/exit", resolveUser, async (req, res) => {
  if (req.user.impersonating) {
    await db.deleteImpersonationToken(String(req.headers["x-auth-token"] || req.query.token || ""));
  }
  res.json({ success: true });
});

app.get("/api/superadmin/plans", requireSuperAdmin, async (req, res) => {
  try {
    res.json(await db.listPlans());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/superadmin/plans", requireSuperAdmin, async (req, res) => {
  try {
    const data = planPayload(req.body);
    if (!data.name) return res.status(400).json({ error: "Plan name is required" });
    res.json({ success: true, plan: await db.createPlan(data) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/superadmin/plans/:id", requireSuperAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid plan id" });
    const data = planPayload(req.body);
    if (data.name === "") return res.status(400).json({ error: "Plan name is required" });
    const plan = await db.updatePlan(id, data);
    if (!plan) return res.status(404).json({ error: "Plan not found" });
    res.json({ success: true, plan });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/superadmin/plans/:id", requireSuperAdmin, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid plan id" });
    await db.deletePlan(id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

if (process.env.WHATSAPP_STUB === "1") {
  app.post("/api/test/parseflow-enforce", async (req, res) => {
    await db.setCreditTestEnforcement(Number(req.body?.orgId), req.body?.on !== false);
    parseflow.clearPlansCache();
    res.json({ success: true });
  });
  app.get("/api/test/whatsapp-outbox", (req, res) => {
    res.json(whatsappOutbox);
  });
  app.post("/api/test/whatsapp-outbox/clear", (req, res) => {
    whatsappOutbox.length = 0;
    res.json({ success: true });
  });
  app.post("/api/test/forget-user-state", (req, res) => {
    for (const key of Object.keys(userState)) delete userState[key];
    res.json({ success: true });
  });
  app.post("/api/test/webhook-drain", async (req, res) => {
    await waitForPipelineIdle();
    res.json({ success: true });
  });
  app.post("/api/test/processing-delay", (req, res) => {
    testHooks.processingDelayMs = Math.max(0, Number(req.body?.ms) || 0);
    res.json({ success: true, ms: testHooks.processingDelayMs });
  });
  app.post("/api/test/export-failures", (req, res) => {
    testHooks.exportFailures = Math.max(0, Number(req.body?.count) || 0);
    res.json({ success: true, count: testHooks.exportFailures });
  });
  app.post("/api/test/run-recovery", async (req, res) => {
    const result = await runRecovery();
    await waitForPipelineIdle();
    res.json({ success: true, ...result });
  });
  app.post("/api/test/inbox-seed", async (req, res) => {
    // Stores a webhook message without processing it, like a crash right after the 200 reply.
    const msg = req.body?.message;
    if (!msg?.from) return res.status(400).json({ error: "message.from required" });
    const row = await db.inboxInsert({
      waMessageId: msg.id ? String(msg.id) : null,
      sender: msg.from,
      payload: msg,
    });
    res.json({ success: true, id: row?.id ?? null });
  });
  app.post("/api/test/queue-export-only", async (req, res) => {
    // Marks a session as queued for export without running the queue, like a crash mid-/end.
    const id = Number(req.body?.sessionId);
    const ended = await db.markSessionEnding(id);
    res.json({ success: Boolean(ended) });
  });
}

const monitorBridge = createMonitorBridge({ pool: db.pool });
monitorBridge.mount(app, resolveUser, requireAdmin, denyImpersonation);
process.once("SIGTERM", () => {
  if (!monitorBridge.active()) process.exit(143);
  monitorBridge.stop().finally(() => process.exit(0));
});

// Global JSON error handler (prevents HTML stack traces on malformed JSON or oversized bodies)
app.use((err, _req, res, _next) => {
  if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) {
    return res.status(400).json({ error: "Invalid JSON payload" });
  }
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ error: "Payload too large" });
  }
  console.error("Unhandled Express error:", err?.message || err);
  res.status(500).json({ error: "Internal server error" });
});

// ---------------- SOCKET.IO ----------------
io.use(async (socket, next) => {
  try {
    const result = await userFromToken(socket.handshake.auth?.token);
    if (!result.user) return next(new Error(result.error || "unauthorized"));
    socket.data.user = result.user;
    next();
  } catch (err) {
    next(new Error("unauthorized"));
  }
});

io.on("connection", (socket) => {
  const orgId = socket.data.user?.orgId;
  if (orgId != null) socket.join(`org:${orgId}`);
  socket.emit("joined", { orgId });
});

// ---------------- START ----------------
(async () => {
  try {
    await db.init();
    await db.initTables();
    ensureExportsDir();
    ensureBillsDir();
    httpServer.listen(process.env.PORT, () => {
      console.log(`🚀 Server running on port ${process.env.PORT}`);
      runRecovery().catch((err) => console.error("Startup recovery:", err.message));
      const gpuCfg = resolveRunpodConfig();
      if (gpuCfg.manageGpu && gpuCfg.idleStop) {
        setInterval(() => {
          getRunpodManager().stopIfIdle().catch((err) => console.error("RunPod idle stop:", err.message));
        }, Math.min(gpuCfg.idleMs, 60 * 1000)).unref();
      }
      monitorBridge.resume();
    });
  } catch (err) {
    console.error("❌ Failed to start server:", err && err.stack ? err.stack : err);
    console.error(
      "Check DATABASE_URL on Render (Web Service → Environment), or local .env. PostgreSQL must be reachable."
    );
    process.exit(1);
  }
})();
