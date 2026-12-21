const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { Client } = require("pg");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const SCRATCH_DB = "whatsapp_admin_bot_migtest";

function buildDbUrl(dbName) {
  if (process.env.DATABASE_URL) {
    const u = new URL(process.env.DATABASE_URL);
    u.pathname = `/${dbName}`;
    return u.toString();
  }
  const user = encodeURIComponent(process.env.DB_USER || "postgres");
  const pass = encodeURIComponent(process.env.DB_PASSWORD || "");
  const host = process.env.DB_HOST || "localhost";
  const port = process.env.DB_PORT || "5432";
  return `postgresql://${user}:${pass}@${host}:${port}/${dbName}`;
}

describe("live HEAD (a4106d6) -> multitenant DB migration rehearsal", () => {
  const adminUrl = buildDbUrl("postgres");
  const scratchUrl = buildDbUrl(SCRATCH_DB);

  before(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [SCRATCH_DB]
      );
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
      await admin.query(`CREATE DATABASE "${SCRATCH_DB}"`);
    } finally {
      await admin.end();
    }

    // Seed exact live HEAD schema + dirty historical rows
    const legacy = new Client({ connectionString: scratchUrl });
    await legacy.connect();
    try {
      await legacy.query(`
        CREATE TABLE groups_table (
          code VARCHAR(50) PRIMARY KEY,
          times JSONB NOT NULL,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE sessions (
          id SERIAL PRIMARY KEY,
          group_code VARCHAR(50) NOT NULL REFERENCES groups_table(code) ON DELETE CASCADE,
          slot VARCHAR(20) NOT NULL,
          owner_phone VARCHAR(50) NOT NULL,
          status VARCHAR(20) DEFAULT 'idle'
            CHECK (status IN ('idle','started','receiving','ended','excel_ready')),
          message_count INT DEFAULT 0,
          excel_path VARCHAR(255) DEFAULT NULL,
          session_date DATE NOT NULL,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          ended_at TIMESTAMPTZ NULL DEFAULT NULL,
          bill_image_path VARCHAR(512) DEFAULT NULL
        );
        CREATE TABLE messages (
          id SERIAL PRIMARY KEY,
          session_id INT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          content TEXT NOT NULL,
          received_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE settings (
          key VARCHAR(50) PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE agents (
          id SERIAL PRIMARY KEY,
          phone VARCHAR(50) NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          session_token VARCHAR(128),
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE group_agents (
          group_code VARCHAR(50) NOT NULL REFERENCES groups_table(code) ON DELETE CASCADE,
          agent_id INT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
          PRIMARY KEY (group_code, agent_id)
        );
      `);

      // Plain-text custom admin password exactly like live HEAD
      await legacy.query(
        `INSERT INTO settings (key, value) VALUES ('admin_password', 'my-live-render-pw-99')`
      );

      await legacy.query(
        `INSERT INTO groups_table (code, times) VALUES
           ('KL-LIVE-01', '["1PM","3PM","6PM","8PM"]'::jsonb),
           ('KL-LIVE-02', '["1PM","8PM"]'::jsonb)`
      );

      await legacy.query(
        `INSERT INTO agents (phone, password_hash) VALUES
           ('919876543210', '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234'),
           ('9876500001',   '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234')`
      );
      await legacy.query(
        `INSERT INTO group_agents (group_code, agent_id) VALUES ('KL-LIVE-01', 1), ('KL-LIVE-02', 2)`
      );

      const { rows: dRows } = await legacy.query(
        `SELECT (NOW() AT TIME ZONE 'Asia/Kolkata')::date::text AS today`
      );
      const todayIst = dRows[0].today;

      // 1 & 2: stale un-ended sessions from past dates for same canonical owner (with/without 91)
      await legacy.query(
        `INSERT INTO sessions (group_code, slot, owner_phone, status, message_count, session_date)
         VALUES
           ('KL-LIVE-01', '1PM', '919876543210', 'receiving', 2, '2026-12-01'),
           ('KL-LIVE-01', '3PM', '9876543210',   'started',   0, '2026-12-05'),
           ('KL-LIVE-01', '1PM', '919876543210', 'receiving', 3, $1),
           ('KL-LIVE-01', '1PM', '9876500001',   'started',   0, $1),
           ('KL-LIVE-02', '8PM', '9876500001',   'excel_ready', 1, '2026-12-10')`,
        [todayIst]
      );

      await legacy.query(
        `INSERT INTO messages (session_id, content) VALUES
           (1, 'ABC 123'),
           (1, 'BC 45'),
           (3, 'ABC 554'),
           (3, 'DABC 1234'),
           (3, 'AB 99'),
           (5, 'C 7')`
      );
    } finally {
      await legacy.end();
    }
  });

  after(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [SCRATCH_DB]
      );
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH_DB}"`);
    } finally {
      await admin.end();
    }
  });

  it("migrates dirty HEAD schema cleanly, preserves every row, and supports env SA password sync", async () => {
    const probeScript = `
      (async () => {
        const db = require("./db");
        const { verifyPassword } = require("./auth");
        await db.init();
        await db.initTables();
        // Run a second time to verify idempotency
        await db.initTables();
        const groups = await db.getGroups(1);
        const agents = await db.listAgents(1);
        const admin = await db.getPrimaryTenantAdmin(1);
        const sa = await db.getSuperAdminByUsername("liveops");
        const { rows: sessions } = await db.pool.query("SELECT id, status, ended_at FROM sessions ORDER BY id ASC");
        const { rows: msgCount } = await db.pool.query("SELECT COUNT(*)::int AS n FROM messages");
        const { rows: idxRows } = await db.pool.query(
          "SELECT indexname FROM pg_indexes WHERE tablename = 'sessions' AND indexname IN ('idx_sessions_one_active_slot','idx_sessions_one_active_owner') ORDER BY indexname"
        );
        await db.pool.end();
        console.log("MIGRATION_JSON:" + JSON.stringify({
          groupCodes: groups.map((g) => g.code).sort(),
          agentUsers: agents.map((a) => a.username).sort(),
          adminUsername: admin.username,
          adminPassOk: verifyPassword("my-live-render-pw-99", admin.password_hash),
          saOk: Boolean(sa) && verifyPassword("liveops-init-pass", sa.password_hash),
          sessions,
          messagesTotal: msgCount[0].n,
          indexes: idxRows.map((r) => r.indexname),
        }));
      })().catch((e) => { console.error(e); process.exit(1); });
    `;

    const out = execFileSync(process.execPath, ["-e", probeScript], {
      cwd: path.join(__dirname, ".."),
      env: {
        ...process.env,
        DATABASE_URL: scratchUrl,
        SUPERADMIN_USERNAME: "liveops",
        SUPERADMIN_PASSWORD: "liveops-init-pass",
      },
      encoding: "utf8",
    });

    const line = out.split(/\r?\n/).find((l) => l.startsWith("MIGRATION_JSON:"));
    assert.ok(line, `Expected MIGRATION_JSON in output, got: ${out}`);
    const res = JSON.parse(line.slice("MIGRATION_JSON:".length));

    assert.deepEqual(res.groupCodes, ["KL-LIVE-01", "KL-LIVE-02"]);
    assert.deepEqual(res.agentUsers, ["919876543210", "9876500001"]);
    assert.equal(res.adminUsername, "admin");
    assert.equal(res.adminPassOk, true, "Live custom plain-text admin password must migrate into bcrypt tenant_admins");
    assert.equal(res.saOk, true, "SUPERADMIN_USERNAME/PASSWORD env vars must seed super_admins");
    assert.equal(res.messagesTotal, 6, "Zero messages may be lost during migration");
    assert.equal(res.sessions.length, 5, "Zero sessions may be lost during migration");
    // Sessions 1 & 2 (stale dates) and session 3 (older duplicate slot vs session 4) must be closed to 'ended'
    assert.equal(res.sessions[0].status, "ended");
    assert.equal(res.sessions[1].status, "ended");
    assert.equal(res.sessions[2].status, "ended");
    assert.equal(res.sessions[3].status, "started");
    assert.equal(res.sessions[4].status, "excel_ready");
    assert.deepEqual(res.indexes, ["idx_sessions_one_active_owner", "idx_sessions_one_active_slot"]);

    // Verify setting SUPERADMIN_PASSWORD later on Render rotates the existing super_admin hash on boot
    const rotateOut = execFileSync(
      process.execPath,
      [
        "-e",
        `(async () => {
          const db = require("./db");
          const { verifyPassword } = require("./auth");
          await db.initTables();
          const sa = await db.getSuperAdminByUsername("liveops");
          await db.pool.end();
          console.log("ROTATED_OK:" + verifyPassword("rotated-env-pass-42", sa.password_hash));
        })().catch((e) => { console.error(e); process.exit(1); });`,
      ],
      {
        cwd: path.join(__dirname, ".."),
        env: {
          ...process.env,
          DATABASE_URL: scratchUrl,
          SUPERADMIN_USERNAME: "liveops",
          SUPERADMIN_PASSWORD: "rotated-env-pass-42",
        },
        encoding: "utf8",
      }
    );
    assert.match(rotateOut, /ROTATED_OK:true/);
  });

  it("adds WhatsApp dedupe/send-time/export columns without touching old rows or queuing old exports", async () => {
    const out = execFileSync(
      process.execPath,
      [
        "-e",
        `(async () => {
          const db = require("./db");
          await db.initTables();
          await db.initTables();
          const { rows: cols } = await db.pool.query(
            "SELECT table_name, column_name FROM information_schema.columns WHERE (table_name = 'messages' AND column_name IN ('wa_message_id','sent_at')) OR (table_name = 'sessions' AND column_name IN ('export_state','export_attempts')) ORDER BY table_name, column_name"
          );
          const { rows: inbox } = await db.pool.query("SELECT to_regclass('public.webhook_inbox') AS t");
          const { rows: oldMsgs } = await db.pool.query("SELECT COUNT(*)::int AS n FROM messages WHERE wa_message_id IS NULL AND sent_at IS NULL");
          const { rows: exportStates } = await db.pool.query("SELECT COUNT(*)::int AS n FROM sessions WHERE export_state IS NOT NULL");
          const pendingExports = await db.sessionsPendingExport();
          const ordered = (await db.getMessages(3)).map((m) => m.content);
          const first = await db.addMessage(4, "NEW 1", { waMessageId: "wamid.MIG1", sentAt: new Date() });
          const dup = await db.addMessage(4, "NEW 1", { waMessageId: "wamid.MIG1", sentAt: new Date() });
          const { rows: s4 } = await db.pool.query("SELECT message_count FROM sessions WHERE id = 4");
          await db.pool.end();
          console.log("PIPELINE_JSON:" + JSON.stringify({
            cols: cols.map((c) => c.table_name + "." + c.column_name),
            inbox: inbox[0].t,
            oldMsgs: oldMsgs[0].n,
            exportStates: exportStates[0].n,
            pendingExports,
            ordered,
            first, dup, count4: s4[0].message_count,
          }));
        })().catch((e) => { console.error(e); process.exit(1); });`,
      ],
      {
        cwd: path.join(__dirname, ".."),
        env: { ...process.env, DATABASE_URL: scratchUrl },
        encoding: "utf8",
      }
    );
    const line = out.split(/\r?\n/).find((l) => l.startsWith("PIPELINE_JSON:"));
    assert.ok(line, `Expected PIPELINE_JSON in output, got: ${out}`);
    const res = JSON.parse(line.slice("PIPELINE_JSON:".length));
    assert.deepEqual(res.cols, [
      "messages.sent_at",
      "messages.wa_message_id",
      "sessions.export_attempts",
      "sessions.export_state",
    ]);
    assert.equal(res.inbox, "webhook_inbox");
    assert.equal(res.oldMsgs, 6, "Old messages keep NULL wa id / send time");
    assert.equal(res.exportStates, 0, "Old sessions must not be queued for Excel export");
    assert.deepEqual(res.pendingExports, []);
    assert.deepEqual(res.ordered, ["ABC 554", "DABC 1234", "AB 99"], "Old rows keep arrival order");
    assert.equal(res.first, true);
    assert.equal(res.dup, false);
    assert.equal(res.count4, 1, "Duplicate WhatsApp id must not bump message_count");
  });

  it("migrates in-app billing tables & columns idempotently and supports SI items, slot results, and rate overrides", async () => {
    const out = execFileSync(
      process.execPath,
      [
        "-e",
        `(async () => {
          const db = require("./db");
          await db.initTables();
          await db.initTables(); // idempotency check
          const { rows: cols } = await db.pool.query(
            "SELECT column_name FROM information_schema.columns WHERE table_name = 'sessions' AND column_name IN ('model_excel_path','validated_excel_path','model_uploaded_at','validated_at','total_si','approved_si','edited_si') ORDER BY column_name"
          );
          const { rows: tbls } = await db.pool.query(
            "SELECT to_regclass('public.session_si_items') AS si, to_regclass('public.slot_results') AS sr, to_regclass('public.rate_configs') AS rc"
          );
          // Default org rate config seeded
          const defRate = await db.getEffectiveRateConfig(1, "KL-LIVE-01");
          // Group-specific rate override
          await db.upsertRateConfig(1, "KL-LIVE-02", { rates: { ...defRate.rates, "1D": 11 }, prizes: defRate.prizes }, "admin");
          const ovrRate = await db.getEffectiveRateConfig(1, "KL-LIVE-02");

          // Slot result shared across org + date + slot (preserving leading zeros!)
          await db.upsertSlotResult(1, "2026-12-10", "8pm", "0042", "admin");
          const sr = await db.getSlotResult(1, "2026-12-10", "8PM");
          const daySessions = await db.getSessions("2026-12-10", 1);

          // SI items: upload -> approve SI 1 with edit -> re-upload keep_approved
          await db.replaceSessionSiItems(5, [
            { si_no: 1, input_text: "BC 04", raw_rows: [{ board: "BC", no: "04", price: 12, set: 1 }], has_na: false },
            { si_no: 2, input_text: "A 7", raw_rows: [{ board: "A", no: "7", price: 12, set: 2 }], has_na: false },
          ], { mode: "reset", modelExcelPath: "uploads/model_excels/s5.xlsm" });

          await db.approveSessionSiItem(5, 1, {
            approvedRows: [{ board: "BC", no: "04", price: 12, set: 5 }],
            wasEdited: true,
            approvedBy: "admin",
          });

          // Re-upload with keep_approved preserves SI 1 approval while updating SI 2 & adding SI 3
          await db.replaceSessionSiItems(5, [
            { si_no: 1, input_text: "BC 04", raw_rows: [{ board: "BC", no: "04", price: 12, set: 1 }], has_na: false },
            { si_no: 2, input_text: "A 7", raw_rows: [{ board: "A", no: "7", price: 12, set: 3 }], has_na: false },
            { si_no: 3, input_text: "C 2", raw_rows: [{ board: "C", no: "2", price: 12, set: 1 }], has_na: false },
          ], { mode: "keep_approved", modelExcelPath: "uploads/model_excels/s5_v2.xlsm" });

          const siItems = await db.getSessionSiItems(5);
          const s5 = await db.getSessionById(5);
          const files = await db.getOrgSessionFiles(1);
          await db.pool.end();
          console.log("BILLING_MIG_JSON:" + JSON.stringify({
            cols: cols.map((c) => c.column_name),
            tbls: tbls[0],
            rate1DDefault: defRate.rates["1D"],
            rate1DOverride: ovrRate.rates["1D"],
            slotResult: sr?.result_4d,
            sessionSlotResult: daySessions[0]?.slot_result,
            siCount: siItems.length,
            si1Approved: siItems[0].is_approved,
            si1Set: siItems[0].approved_rows[0].set,
            si2Set: siItems[1].raw_rows[0].set,
            s5Totals: { total: s5.total_si, approved: s5.approved_si, edited: s5.edited_si },
            hasModelPathInOrgFiles: files.some((f) => f.model_excel_path === "uploads/model_excels/s5_v2.xlsm"),
          }));
        })().catch((e) => { console.error(e); process.exit(1); });`,
      ],
      {
        cwd: path.join(__dirname, ".."),
        env: { ...process.env, DATABASE_URL: scratchUrl },
        encoding: "utf8",
      }
    );
    const line = out.split(/\r?\n/).find((l) => l.startsWith("BILLING_MIG_JSON:"));
    assert.ok(line, `Expected BILLING_MIG_JSON in output, got: ${out}`);
    const res = JSON.parse(line.slice("BILLING_MIG_JSON:".length));
    assert.deepEqual(res.cols, [
      "approved_si",
      "edited_si",
      "model_excel_path",
      "model_uploaded_at",
      "total_si",
      "validated_at",
      "validated_excel_path",
    ]);
    assert.deepEqual(res.tbls, {
      si: "session_si_items",
      sr: "slot_results",
      rc: "rate_configs",
    });
    assert.equal(res.rate1DDefault, 10.4);
    assert.equal(res.rate1DOverride, 11);
    assert.equal(res.slotResult, "0042");
    assert.equal(res.sessionSlotResult, "0042");
    assert.equal(res.siCount, 3);
    assert.equal(res.si1Approved, true);
    assert.equal(res.si1Set, 5);
    assert.equal(res.si2Set, 3);
    assert.deepEqual(res.s5Totals, { total: 3, approved: 1, edited: 1 });
    assert.equal(res.hasModelPathInOrgFiles, true);
  });
});
