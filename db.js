const { Pool, Client } = require("pg");
require("dotenv").config();
const { canonicalPhone, normalizePhoneDigits } = require("./phone");
const { hashPassword, isBcryptHash } = require("./auth");
const { DEFAULT_RATE_CONFIG } = require("./kl-engine");
const { resolveRolePermissions, resolveCustomRolePermissions } = require("./permissions");
const rateCfg = require("./rate-config");

function phoneMatchKey(phone) {
  const canonical = canonicalPhone(phone);
  if (canonical) return canonical;
  return normalizePhoneDigits(phone);
}

const PHONE_MATCH_SQL = `
  CASE
    WHEN length(regexp_replace(phone, '\\D', '', 'g')) >= 10
      THEN right(regexp_replace(phone, '\\D', '', 'g'), 10)
    ELSE regexp_replace(phone, '\\D', '', 'g')
  END
`;

function parseTimes(row) {
  const t = row.times;
  if (t == null) return null;
  if (typeof t === "object") return t;
  return JSON.parse(t);
}

function sslFromUrl(url) {
  if (!url) return false;
  if (url.includes("localhost") || url.includes("127.0.0.1")) return false;
  return { rejectUnauthorized: false };
}

function createPool() {
  const url = process.env.DATABASE_URL;
  if (url) {
    return new Pool({
      connectionString: url,
      max: 10,
      ssl: sslFromUrl(url),
    });
  }

  const { DB_USER, DB_PASSWORD, DB_NAME } = process.env;
  if (!DB_USER || !DB_PASSWORD || !DB_NAME) {
    throw new Error(
      "Database env vars missing. On Render: Dashboard → your Web Service → Environment → add DATABASE_URL " +
        "(copy Internal Database URL from your Render PostgreSQL → Connections). " +
        "Locally: use DATABASE_URL or set DB_HOST, DB_USER, DB_PASSWORD, DB_NAME in .env"
    );
  }

  return new Pool({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT) || 5432,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    max: 10,
  });
}

let pool = createPool();
// Without a listener, a dropped idle connection would crash the server.
pool.on("error", (err) => console.error("Database connection lost:", err.message));

async function init() {
  if (process.env.DATABASE_URL) {
    const c = await pool.connect();
    c.release();
    console.log("✅ Database connection OK");
    return;
  }

  const dbName = process.env.DB_NAME;
  if (!dbName) throw new Error("DB_NAME is required when DATABASE_URL is not set");

  const admin = new Client({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT) || 5432,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: "postgres",
  });
  await admin.connect();
  try {
    const { rows } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (!rows.length) {
      const safe = dbName.replace(/"/g, '""');
      await admin.query(`CREATE DATABASE "${safe}"`);
      console.log("✅ Database created");
    } else {
      console.log("✅ Database ensured");
    }
  } finally {
    await admin.end();
  }
}

async function initTables() {
  const conn = await pool.connect();
  try {
    await conn.query(`
      CREATE TABLE IF NOT EXISTS groups_table (
        code VARCHAR(50) PRIMARY KEY,
        times JSONB NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS sessions (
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
        ended_at TIMESTAMPTZ NULL DEFAULT NULL
      )
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS messages (
        id SERIAL PRIMARY KEY,
        session_id INT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        received_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS settings (
        key VARCHAR(50) PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

    const { rows: settings } = await conn.query(
      "SELECT * FROM settings WHERE key = 'admin_password'"
    );
    if (!settings.length) {
      await conn.query("INSERT INTO settings (key, value) VALUES ('admin_password', $1)", [
        hashPassword(process.env.ADMIN_PASSWORD || "admin123"),
      ]);
    } else if (!isBcryptHash(settings[0].value)) {
      await conn.query("UPDATE settings SET value = $1 WHERE key = 'admin_password'", [
        hashPassword(settings[0].value),
      ]);
    }

    const { rows: adminUser } = await conn.query(
      "SELECT * FROM settings WHERE key = 'admin_username'"
    );
    if (!adminUser.length) {
      await conn.query("INSERT INTO settings (key, value) VALUES ('admin_username', $1)", [
        process.env.ADMIN_USERNAME || "admin",
      ]);
    }
    if (process.env.ADMIN_PHONE) {
      await conn.query(
        `INSERT INTO settings (key, value) VALUES ('admin_phone', $1)
         ON CONFLICT (key) DO NOTHING`,
        [String(process.env.ADMIN_PHONE)]
      );
    }

    await conn.query(`
      CREATE TABLE IF NOT EXISTS agents (
        id SERIAL PRIMARY KEY,
        phone VARCHAR(50) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        session_token VARCHAR(128),
        username VARCHAR(50),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await conn.query(`ALTER TABLE agents ADD COLUMN IF NOT EXISTS username VARCHAR(50)`);
    await conn.query(`UPDATE agents SET username = phone WHERE username IS NULL OR username = ''`);
    await conn.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_username_unique ON agents (LOWER(username))`
    );

    await conn.query(`
      CREATE TABLE IF NOT EXISTS group_agents (
        group_code VARCHAR(50) NOT NULL REFERENCES groups_table(code) ON DELETE CASCADE,
        agent_id INT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        PRIMARY KEY (group_code, agent_id)
      )
    `);

    await conn.query(
      "CREATE INDEX IF NOT EXISTS idx_group_agents_agent_id ON group_agents(agent_id)"
    );

    await conn.query(`
      CREATE TABLE IF NOT EXISTS managers (
        id SERIAL PRIMARY KEY,
        phone VARCHAR(50) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        session_token VARCHAR(128),
        username VARCHAR(50),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await conn.query(`ALTER TABLE managers ADD COLUMN IF NOT EXISTS username VARCHAR(50)`);
    await conn.query(`UPDATE managers SET username = phone WHERE username IS NULL OR username = ''`);
    await conn.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_managers_username_unique ON managers (LOWER(username))`
    );

    await conn.query(`
      CREATE TABLE IF NOT EXISTS group_managers (
        group_code VARCHAR(50) NOT NULL REFERENCES groups_table(code) ON DELETE CASCADE,
        manager_id INT NOT NULL REFERENCES managers(id) ON DELETE CASCADE,
        PRIMARY KEY (group_code, manager_id)
      )
    `);

    await conn.query(
      "CREATE INDEX IF NOT EXISTS idx_group_managers_manager_id ON group_managers(manager_id)"
    );

    await conn.query(
      `INSERT INTO settings (key, value) VALUES ('managers_can_edit_groups', '0')
       ON CONFLICT (key) DO NOTHING`
    );

    await initTenancy(conn);

    await conn.query(
      `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS bill_image_path VARCHAR(512) DEFAULT NULL`
    );

    await conn.query(`
      CREATE TABLE IF NOT EXISTS whatsapp_picks (
        phone VARCHAR(50) PRIMARY KEY,
        group_code VARCHAR(50) NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Pre-index cleanup for legacy databases (e.g. Render live migrating from HEAD):
    // 1. Close forgotten active sessions older than yesterday IST (preserves midnight crossover)
    await conn.query(`
      UPDATE sessions
      SET status = 'ended', ended_at = COALESCE(ended_at, NOW())
      WHERE status IN ('started', 'receiving')
        AND session_date < ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - INTERVAL '1 day')::date
    `);

    // 2. Deduplicate any remaining active rows per (group_code, slot, session_date), keeping newest id
    await conn.query(`
      UPDATE sessions s
      SET status = 'ended', ended_at = COALESCE(s.ended_at, NOW())
      WHERE s.status IN ('started', 'receiving')
        AND EXISTS (
          SELECT 1 FROM sessions newer
          WHERE newer.status IN ('started', 'receiving')
            AND newer.group_code = s.group_code
            AND newer.slot = s.slot
            AND newer.session_date = s.session_date
            AND newer.id > s.id
        )
    `);

    // 3. Deduplicate any remaining active rows per canonical owner_phone, keeping newest id
    await conn.query(`
      WITH ranked AS (
        SELECT id,
          ROW_NUMBER() OVER (
            PARTITION BY (
              CASE
                WHEN length(regexp_replace(owner_phone, '\\D', '', 'g')) >= 10
                  THEN right(regexp_replace(owner_phone, '\\D', '', 'g'), 10)
                ELSE regexp_replace(owner_phone, '\\D', '', 'g')
              END
            )
            ORDER BY id DESC
          ) AS rn
        FROM sessions
        WHERE status IN ('started', 'receiving')
      )
      UPDATE sessions s
      SET status = 'ended', ended_at = COALESCE(s.ended_at, NOW())
      FROM ranked r
      WHERE s.id = r.id AND r.rn > 1
    `);

    await conn.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_active_slot
      ON sessions (group_code, slot, session_date)
      WHERE status IN ('started', 'receiving')
    `);

    await conn.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_active_owner
      ON sessions (
        (
          CASE
            WHEN length(regexp_replace(owner_phone, '\\D', '', 'g')) >= 10
              THEN right(regexp_replace(owner_phone, '\\D', '', 'g'), 10)
            ELSE regexp_replace(owner_phone, '\\D', '', 'g')
          END
        )
      )
      WHERE status IN ('started', 'receiving')
    `);

    await initWebhookPipeline(conn);
    await initBillingTables(conn);

    const { rows: pickRows } = await conn.query(
      "SELECT phone, group_code FROM whatsapp_picks"
    );
    for (const row of pickRows) {
      const key = phoneMatchKey(row.phone);
      if (!key || key === row.phone) continue;
      await conn.query("DELETE FROM whatsapp_picks WHERE phone = $1", [row.phone]);
      await conn.query(
        `INSERT INTO whatsapp_picks (phone, group_code, updated_at)
         VALUES ($1, $2, CURRENT_TIMESTAMP)
         ON CONFLICT (phone) DO UPDATE
           SET group_code = EXCLUDED.group_code,
               updated_at = CURRENT_TIMESTAMP`,
        [key, row.group_code]
      );
    }

    console.log("✅ Database tables initialized");
  } finally {
    conn.release();
  }
}

async function initWebhookPipeline(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS webhook_inbox (
      id SERIAL PRIMARY KEY,
      wa_message_id TEXT NULL,
      sender VARCHAR(50) NOT NULL DEFAULT '',
      payload JSONB NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      processed_at TIMESTAMPTZ NULL,
      attempts INT NOT NULL DEFAULT 0,
      last_error TEXT NULL
    )
  `);
  await conn.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_inbox_wa_id
    ON webhook_inbox (wa_message_id) WHERE wa_message_id IS NOT NULL
  `);
  await conn.query(`
    CREATE INDEX IF NOT EXISTS idx_webhook_inbox_pending
    ON webhook_inbox (id) WHERE processed_at IS NULL
  `);

  await conn.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS wa_message_id TEXT NULL`);
  await conn.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ NULL`);
  await conn.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_wa_id
    ON messages (wa_message_id) WHERE wa_message_id IS NOT NULL
  `);
  await conn.query(`CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages (session_id)`);

  await conn.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS export_state VARCHAR(12) NULL`);
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS export_attempts INT NOT NULL DEFAULT 0`
  );
}

async function initBillingTables(conn) {
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_excel_path VARCHAR(512) DEFAULT NULL`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS validated_excel_path VARCHAR(512) DEFAULT NULL`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_uploaded_at TIMESTAMPTZ DEFAULT NULL`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS validated_at TIMESTAMPTZ DEFAULT NULL`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS total_si INT NOT NULL DEFAULT 0`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS approved_si INT NOT NULL DEFAULT 0`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS edited_si INT NOT NULL DEFAULT 0`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ai_status VARCHAR(24) DEFAULT NULL`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ai_job_id VARCHAR(64) DEFAULT NULL`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ai_error VARCHAR(500) DEFAULT NULL`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ai_started_at TIMESTAMPTZ DEFAULT NULL`
  );
  await conn.query(
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ai_finished_at TIMESTAMPTZ DEFAULT NULL`
  );

  await conn.query(`
    CREATE TABLE IF NOT EXISTS session_si_items (
      id SERIAL PRIMARY KEY,
      session_id INT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      si_no INT NOT NULL,
      input_text TEXT NOT NULL DEFAULT '',
      confidence VARCHAR(32) DEFAULT NULL,
      raw_rows JSONB NOT NULL DEFAULT '[]'::jsonb,
      approved_rows JSONB DEFAULT NULL,
      is_approved BOOLEAN NOT NULL DEFAULT FALSE,
      was_edited BOOLEAN NOT NULL DEFAULT FALSE,
      has_na BOOLEAN NOT NULL DEFAULT FALSE,
      approved_by VARCHAR(80) DEFAULT NULL,
      approved_at TIMESTAMPTZ DEFAULT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (session_id, si_no)
    )
  `);
  await conn.query(
    `CREATE INDEX IF NOT EXISTS idx_session_si_items_session ON session_si_items(session_id, si_no)`
  );

  await conn.query(`
    CREATE TABLE IF NOT EXISTS slot_results (
      id SERIAL PRIMARY KEY,
      org_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      result_date DATE NOT NULL,
      slot VARCHAR(20) NOT NULL,
      result_4d VARCHAR(16) NOT NULL,
      updated_by VARCHAR(80) DEFAULT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (org_id, result_date, slot)
    )
  `);
  await conn.query(
    `CREATE INDEX IF NOT EXISTS idx_slot_results_lookup ON slot_results(org_id, result_date, slot)`
  );

  await conn.query(`
    CREATE TABLE IF NOT EXISTS rate_configs (
      id SERIAL PRIMARY KEY,
      org_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      group_code VARCHAR(50) DEFAULT NULL REFERENCES groups_table(code) ON UPDATE CASCADE ON DELETE CASCADE,
      rates JSONB NOT NULL,
      prizes JSONB NOT NULL,
      updated_by VARCHAR(80) DEFAULT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Idempotently upgrade group_code foreign keys to ON UPDATE CASCADE ON DELETE CASCADE so group rename never violates FK
  await conn.query(`
    DO $$
    DECLARE
      rec RECORD;
    BEGIN
      FOR rec IN
        SELECT c.conname, t.relname AS tbl
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_class ft ON ft.oid = c.confrelid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f'
          AND ft.relname = 'groups_table'
          AND a.attname = 'group_code'
          AND t.relname IN ('sessions', 'group_agents', 'group_managers', 'rate_configs')
          AND c.confupdtype <> 'c'
      LOOP
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', rec.tbl, rec.conname);
        EXECUTE format(
          'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (group_code) REFERENCES groups_table(code) ON UPDATE CASCADE ON DELETE CASCADE',
          rec.tbl,
          rec.conname
        );
      END LOOP;
    END $$;
  `);
  await conn.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rate_configs_org_default
    ON rate_configs (org_id) WHERE group_code IS NULL
  `);
  await conn.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rate_configs_org_group
    ON rate_configs (org_id, group_code) WHERE group_code IS NOT NULL
  `);

  // Seed org-wide default rate config for any organization missing one
  await conn.query(
    `INSERT INTO rate_configs (org_id, group_code, rates, prizes)
     SELECT o.id, NULL, $1::jsonb, $2::jsonb
     FROM organizations o
     WHERE NOT EXISTS (
       SELECT 1 FROM rate_configs rc WHERE rc.org_id = o.id AND rc.group_code IS NULL
     )`,
    [JSON.stringify(DEFAULT_RATE_CONFIG.rates), JSON.stringify(DEFAULT_RATE_CONFIG.prizes)]
  );

  await conn.query(`ALTER TABLE rate_configs ADD COLUMN IF NOT EXISTS is_partial BOOLEAN NOT NULL DEFAULT FALSE`);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS session_rate_snapshots (
      session_id INT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      rates JSONB NOT NULL,
      prizes JSONB NOT NULL,
      frozen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS custom_roles (
      id SERIAL PRIMARY KEY,
      org_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      name VARCHAR(80) NOT NULL,
      permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await conn.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_roles_org_name ON custom_roles (org_id, LOWER(name))`);
  // NO ACTION: a role in use cannot be deleted, but deleting the whole organisation still cascades.
  await conn.query(`ALTER TABLE managers ADD COLUMN IF NOT EXISTS custom_role_id INT DEFAULT NULL REFERENCES custom_roles(id)`);

  // One transaction, so a crash cannot leave the table without its exemptions.
  await conn.query("BEGIN");
  try {
  await conn.query("SELECT pg_advisory_xact_lock(hashtext('parseflow_charges_init'))");
  const { rows: hadCharges } = await conn.query("SELECT to_regclass('parseflow_charges') AS t");
  await conn.query(`
    CREATE TABLE IF NOT EXISTS parseflow_charges (
      session_id INT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      org_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      messages INT NOT NULL,
      credits INT NOT NULL CHECK (credits >= 0),
      idempotency_key TEXT NOT NULL UNIQUE,
      status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','charged','exempt')),
      parseflow_ref TEXT,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      charged_at TIMESTAMPTZ
    )
  `);
  if (!hadCharges[0].t) {
    // Sessions processed before credits existed are never charged afterwards.
    await conn.query(`
      INSERT INTO parseflow_charges (session_id, org_id, messages, credits, idempotency_key, status)
      SELECT s.id, g.org_id, COALESCE(s.message_count, 0), 0, 'exempt-' || s.id, 'exempt'
      FROM sessions s JOIN groups_table g ON g.code = s.group_code
      WHERE g.org_id IS NOT NULL AND (s.model_excel_path IS NOT NULL OR s.model_uploaded_at IS NOT NULL)
      ON CONFLICT DO NOTHING
    `);
  }
  await conn.query("COMMIT");
  } catch (err) {
    await conn.query("ROLLBACK");
    throw err;
  }

  const { rows: orgs } = await conn.query("SELECT id FROM organizations ORDER BY id");
  for (const { id } of orgs) {
    await withBillingLock(id, async (tx) => {
      await migrateLegacyOverridesTx(tx, id);
      await freezeMissingTx(tx, id);
    });
  }
}

const DEFAULT_ORG_ID = 1;

async function initTenancy(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS plans (
      id SERIAL PRIMARY KEY,
      name VARCHAR(80) NOT NULL,
      price_monthly NUMERIC(12,2) NOT NULL DEFAULT 0,
      currency VARCHAR(8) NOT NULL DEFAULT 'INR',
      message_limit INT,
      max_groups INT,
      max_agents INT,
      features TEXT NOT NULL DEFAULT '',
      is_public BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INT NOT NULL DEFAULT 0,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS organizations (
      id SERIAL PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      slug VARCHAR(80) NOT NULL UNIQUE,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
      plan_id INT REFERENCES plans(id) ON DELETE SET NULL,
      managers_can_edit_groups BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await conn.query(
    "ALTER TABLE organizations ADD COLUMN IF NOT EXISTS role_permissions JSONB NOT NULL DEFAULT '{}'::jsonb"
  );

  const { rows: legacyEdit } = await conn.query(
    "SELECT value FROM settings WHERE key = 'managers_can_edit_groups'"
  );
  const legacyCanEdit = legacyEdit[0]?.value === "1";
  await conn.query(
    `INSERT INTO organizations (id, name, slug, managers_can_edit_groups)
     VALUES ($1, 'Default', 'default', $2)
     ON CONFLICT (id) DO NOTHING`,
    [DEFAULT_ORG_ID, legacyCanEdit]
  );
  await conn.query(
    `SELECT setval(pg_get_serial_sequence('organizations','id'),
       GREATEST((SELECT MAX(id) FROM organizations), 1))`
  );

  for (const table of ["groups_table", "agents", "managers"]) {
    await conn.query(
      `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS org_id INT NOT NULL DEFAULT ${DEFAULT_ORG_ID}
       REFERENCES organizations(id) ON DELETE CASCADE`
    );
    await conn.query(`CREATE INDEX IF NOT EXISTS idx_${table}_org_id ON ${table}(org_id)`);
  }

  await conn.query(`
    CREATE TABLE IF NOT EXISTS tenant_admins (
      id SERIAL PRIMARY KEY,
      org_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      username VARCHAR(50) NOT NULL,
      phone VARCHAR(50) NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      session_token VARCHAR(128),
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await conn.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_tenant_admins_username ON tenant_admins (LOWER(username))"
  );

  const { rows: existingAdmins } = await conn.query(
    "SELECT 1 FROM tenant_admins WHERE org_id = $1 LIMIT 1",
    [DEFAULT_ORG_ID]
  );
  if (!existingAdmins.length) {
    const { rows: s } = await conn.query(
      "SELECT key, value FROM settings WHERE key IN ('admin_username','admin_password','admin_phone')"
    );
    const map = Object.fromEntries(s.map((r) => [r.key, r.value]));
    await conn.query(
      `INSERT INTO tenant_admins (org_id, username, phone, password_hash)
       VALUES ($1, $2, $3, $4)`,
      [
        DEFAULT_ORG_ID,
        String(map.admin_username || process.env.ADMIN_USERNAME || "admin").toLowerCase(),
        String(map.admin_phone || ""),
        map.admin_password || hashPassword(process.env.ADMIN_PASSWORD || "admin123"),
      ]
    );
  }

  await conn.query(`
    CREATE TABLE IF NOT EXISTS super_admins (
      id SERIAL PRIMARY KEY,
      username VARCHAR(50) NOT NULL,
      password_hash TEXT NOT NULL,
      session_token VARCHAR(128),
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await conn.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_super_admins_username ON super_admins (LOWER(username))"
  );
  const { rows: supers } = await conn.query(
    "SELECT id, username, password_hash FROM super_admins ORDER BY id LIMIT 1"
  );
  const envSaUser = process.env.SUPERADMIN_USERNAME
    ? String(process.env.SUPERADMIN_USERNAME).trim().toLowerCase()
    : null;
  const envSaPass = process.env.SUPERADMIN_PASSWORD || null;
  if (!supers.length) {
    await conn.query("INSERT INTO super_admins (username, password_hash) VALUES ($1, $2)", [
      envSaUser || "superadmin",
      hashPassword(envSaPass || "superadmin123"),
    ]);
  } else if (envSaPass) {
    await conn.query(
      "UPDATE super_admins SET username = COALESCE($1, username), password_hash = $2 WHERE id = $3",
      [envSaUser, hashPassword(envSaPass), supers[0].id]
    );
  }

  await conn.query(`
    CREATE TABLE IF NOT EXISTS impersonation_tokens (
      token VARCHAR(128) PRIMARY KEY,
      org_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      super_admin_id INT NOT NULL REFERENCES super_admins(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Kept out of `organizations` so `SELECT o.*` queries can never expose the secret.
  await conn.query(`
    CREATE TABLE IF NOT EXISTS org_integrations (
      org_id INT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
      parseflow_api_key TEXT,
      parseflow_connected_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // NULL means the default limits; an empty array turns low-credit alerts off.
  await conn.query("ALTER TABLE org_integrations ADD COLUMN IF NOT EXISTS credit_alert_limits INT[]");
  const { rows: planCount } = await conn.query("SELECT COUNT(*)::int AS n FROM plans");
  if (!planCount[0].n) {
    await conn.query(`
      INSERT INTO plans (name, price_monthly, message_limit, max_groups, max_agents, features, sort_order)
      VALUES
        ('Starter', 999, 5000, 5, 5, 'Excel exports\nBill uploads', 1),
        ('Pro', 2999, 25000, 25, 25, 'Managers & agents\nDashboard analytics', 2),
        ('Enterprise', 7999, NULL, NULL, NULL, 'Priority support\nAll features', 3)
    `);
  }
}

function orgFilter(alias, orgId, params) {
  if (orgId == null) return "";
  params.push(orgId);
  return ` AND ${alias}.org_id = $${params.length}`;
}

function parseIdList(row, key) {
  const v = row[key];
  if (v == null) return [];
  if (Array.isArray(v)) return v.map(Number).filter((n) => !Number.isNaN(n));
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p.map(Number) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseAgentIds(row) {
  return parseIdList(row, "agent_ids");
}

function parseManagerIds(row) {
  return parseIdList(row, "manager_ids");
}

const GROUP_IDS_SELECT = `
  COALESCE(
    (SELECT json_agg(ga.agent_id ORDER BY ga.agent_id)
     FROM group_agents ga WHERE ga.group_code = g.code),
    '[]'::json
  ) AS agent_ids,
  COALESCE(
    (SELECT json_agg(gm.manager_id ORDER BY gm.manager_id)
     FROM group_managers gm WHERE gm.group_code = g.code),
    '[]'::json
  ) AS manager_ids
`;

function mapGroupRow(r) {
  return {
    ...r,
    times: parseTimes(r),
    agent_ids: parseAgentIds(r),
    manager_ids: parseManagerIds(r),
  };
}

// Groups (includes agent_ids + manager_ids for admin UI). orgId null = all orgs.
async function getGroups(orgId = null) {
  const params = [];
  const where = orgId == null ? "" : "WHERE g.org_id = $1";
  if (orgId != null) params.push(orgId);
  const { rows } = await pool.query(
    `
    SELECT g.code, g.times, g.created_at, g.org_id,
      ${GROUP_IDS_SELECT}
    FROM groups_table g
    ${where}
    ORDER BY g.created_at DESC
  `,
    params
  );
  return rows.map(mapGroupRow);
}

async function groupInOrg(code, orgId) {
  const { rows } = await pool.query(
    "SELECT 1 FROM groups_table WHERE code = $1 AND org_id = $2 LIMIT 1",
    [code, orgId]
  );
  return rows.length > 0;
}

/** Keep only ids that belong to the org (agents or managers table). */
async function filterIdsInOrg(table, ids, orgId) {
  if (!["agents", "managers"].includes(table)) throw new Error("bad table");
  const nums = (ids || []).map(Number).filter((n) => Number.isFinite(n));
  if (!nums.length) return [];
  const { rows } = await pool.query(
    `SELECT id FROM ${table} WHERE org_id = $1 AND id = ANY($2::int[])`,
    [orgId, nums]
  );
  return rows.map((r) => r.id);
}

async function getGroupsForAgent(agentId) {
  const { rows } = await pool.query(
    `
    SELECT g.code, g.times, g.created_at,
      ${GROUP_IDS_SELECT}
    FROM groups_table g
    INNER JOIN group_agents ga ON ga.group_code = g.code AND ga.agent_id = $1
    ORDER BY g.created_at DESC
  `,
    [agentId]
  );
  return rows.map(mapGroupRow);
}

async function getGroupsForManager(managerId) {
  const { rows } = await pool.query(
    `
    SELECT g.code, g.times, g.created_at,
      ${GROUP_IDS_SELECT}
    FROM groups_table g
    INNER JOIN group_managers gm ON gm.group_code = g.code AND gm.manager_id = $1
    ORDER BY g.created_at DESC
  `,
    [managerId]
  );
  return rows.map(mapGroupRow);
}

/** Groups visible on WhatsApp for an agent phone: only assigned groups. */
async function getGroupsForWhatsappPhone(phoneDigits) {
  const key = phoneMatchKey(phoneDigits);
  if (!key) return [];
  const { rows } = await pool.query(
    `
    SELECT g.code, g.times, g.created_at,
      ${GROUP_IDS_SELECT}
    FROM groups_table g
    WHERE g.code IN (
      SELECT ga3.group_code
      FROM group_agents ga3
      INNER JOIN agents a ON a.id = ga3.agent_id
      WHERE (
        CASE
          WHEN length(regexp_replace(a.phone, '\\D', '', 'g')) >= 10
            THEN right(regexp_replace(a.phone, '\\D', '', 'g'), 10)
          ELSE regexp_replace(a.phone, '\\D', '', 'g')
        END
      ) = $1
    )
    ORDER BY g.created_at DESC
  `,
    [key]
  );
  return rows.map(mapGroupRow);
}

async function getGroup(code) {
  const { rows } = await pool.query("SELECT * FROM groups_table WHERE code = $1", [code]);
  if (!rows.length) return null;
  return { ...rows[0], times: parseTimes(rows[0]) };
}

async function setGroupAgents(groupCode, agentIds) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM group_agents WHERE group_code = $1", [groupCode]);
    for (const id of agentIds || []) {
      const n = Number(id);
      if (!Number.isFinite(n)) continue;
      await client.query(
        "INSERT INTO group_agents (group_code, agent_id) VALUES ($1, $2) ON CONFLICT (group_code, agent_id) DO NOTHING",
        [groupCode, n]
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

async function setGroupManagers(groupCode, managerIds) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM group_managers WHERE group_code = $1", [groupCode]);
    for (const id of managerIds || []) {
      const n = Number(id);
      if (!Number.isFinite(n)) continue;
      await client.query(
        "INSERT INTO group_managers (group_code, manager_id) VALUES ($1, $2) ON CONFLICT (group_code, manager_id) DO NOTHING",
        [groupCode, n]
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

async function addGroup(code, times, agentIds = [], managerIds = [], orgId = DEFAULT_ORG_ID) {
  await pool.query("INSERT INTO groups_table (code, times, org_id) VALUES ($1, $2::jsonb, $3)", [
    code,
    JSON.stringify(times),
    orgId,
  ]);
  await setGroupAgents(code, agentIds);
  await setGroupManagers(code, managerIds);
}

/** Runs a group mutation under the billing lock so freezing never sees a half-renamed group. */
async function withGroupBillingLock(code, fn) {
  const { rows } = await pool.query("SELECT org_id FROM groups_table WHERE code = $1", [code]);
  return rows[0]?.org_id != null ? withBillingLock(rows[0].org_id, fn) : fn(pool);
}

const MEMBER_KINDS = {
  agents: { link: "group_agents", col: "agent_id", one: "Agent" },
  managers: { link: "group_managers", col: "manager_id", one: "Manager" },
};
const assignError = (status, message) => Object.assign(new Error(message), { status });

/** Applies { agents?, managers? } add/remove lists to one group. `byManager` limits it to that manager's groups. */
async function changeGroupMembersTx(conn, orgId, code, changes, byManager = null) {
  const g = await conn.query("SELECT 1 FROM groups_table WHERE code = $1 AND org_id = $2 FOR KEY SHARE", [code, orgId]);
  if (byManager != null) {
    const ok = g.rows.length && (await conn.query("SELECT 1 FROM group_managers WHERE group_code = $1 AND manager_id = $2", [code, byManager])).rows.length;
    if (!ok) throw assignError(403, "Forbidden");
  } else if (!g.rows.length) throw assignError(404, "Group not found");
  for (const [kind, { link, col, one }] of Object.entries(MEMBER_KINDS)) {
    const { add = [], remove = [] } = changes[kind] || {};
    if (add.length) {
      const found = await conn.query(`SELECT id FROM ${kind} WHERE org_id = $1 AND id = ANY($2::int[]) FOR KEY SHARE`, [orgId, add]);
      if (found.rows.length !== add.length) throw assignError(404, `${one} not found. Refresh and try again.`);
      await conn.query(`INSERT INTO ${link} (group_code, ${col}) SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING`, [code, add]);
    }
    if (remove.length) await conn.query(`DELETE FROM ${link} WHERE group_code = $1 AND ${col} = ANY($2::int[])`, [code, remove]);
  }
  const { rows } = await conn.query(`SELECT ${GROUP_IDS_SELECT} FROM groups_table g WHERE g.code = $1`, [code]);
  return { agent_ids: parseAgentIds(rows[0]), manager_ids: parseManagerIds(rows[0]) };
}
const changeGroupMembers = (orgId, code, changes, byManager) =>
  withBillingLock(orgId, (conn) => changeGroupMembersTx(conn, orgId, code, changes, byManager));

/** Adds and removes groups for one agent or manager. Returns the resulting group codes. */
function changeMemberGroups(orgId, kind, id, { add = [], remove = [] }) {
  const { link, col, one } = MEMBER_KINDS[kind];
  return withBillingLock(orgId, async (conn) => {
    const who = await conn.query(`SELECT 1 FROM ${kind} WHERE id = $1 AND org_id = $2 FOR KEY SHARE`, [id, orgId]);
    if (!who.rows.length) throw assignError(404, `${one} not found`);
    // Removals are checked too: a group renamed meanwhile would otherwise keep the assignment.
    const codes = [...add, ...remove];
    if (codes.length) {
      const found = new Set((await conn.query("SELECT code FROM groups_table WHERE org_id = $1 AND code = ANY($2::text[]) FOR KEY SHARE", [orgId, codes])).rows.map((r) => r.code));
      const missing = codes.find((c) => !found.has(c));
      if (missing) throw assignError(404, `Group ${missing} not found. It may have been renamed or deleted. Reopen this and try again.`);
    }
    if (add.length) {
      await conn.query(`INSERT INTO ${link} (group_code, ${col}) SELECT unnest($1::text[]), $2 ON CONFLICT DO NOTHING`, [add, id]);
    }
    if (remove.length) await conn.query(`DELETE FROM ${link} WHERE ${col} = $1 AND group_code = ANY($2::text[])`, [id, remove]);
    return (await conn.query(`SELECT group_code FROM ${link} WHERE ${col} = $1 ORDER BY group_code`, [id])).rows.map((r) => r.group_code);
  });
}

async function updateGroup(oldCode, newCode, times, agentIds, managerIds, members) {
  const q = (c) => c.query("UPDATE groups_table SET code = $1, times = $2::jsonb WHERE code = $3", [
    newCode,
    JSON.stringify(times),
    oldCode,
  ]);
  if (members) {
    await withBillingLock(members.orgId, async (conn) => {
      await changeGroupMembersTx(conn, members.orgId, oldCode, members.changes, members.byManager);
      await q(conn);
    });
  } else await (oldCode !== newCode ? withGroupBillingLock(oldCode, q) : q(pool));
  if (oldCode !== newCode) {
    await pool.query("UPDATE sessions SET validated_excel_path = NULL WHERE group_code = $1", [newCode]);
  }
  if (agentIds !== undefined) {
    await setGroupAgents(newCode, agentIds);
  }
  if (managerIds !== undefined) {
    await setGroupManagers(newCode, managerIds);
  }
}

async function deleteGroup(code) {
  await withGroupBillingLock(code, (c) => c.query("DELETE FROM groups_table WHERE code = $1", [code]));
}

// Sessions
async function createSession(group_code, slot, owner_phone, session_date) {
  try {
    const { rows } = await pool.query(
      `INSERT INTO sessions (group_code, slot, owner_phone, status, session_date)
       VALUES ($1, $2, $3, 'started', $4)
       RETURNING id`,
      [group_code, slot, owner_phone, session_date]
    );
    return rows[0].id;
  } catch (err) {
    if (err && err.code === "23505") {
      const conflict = new Error("SESSION_CONFLICT");
      conflict.code = "SESSION_CONFLICT";
      conflict.constraint = err.constraint || "";
      throw conflict;
    }
    throw err;
  }
}

async function getActiveSession(owner_phone, session_date) {
  const { rows } = await pool.query(
    `SELECT * FROM sessions WHERE owner_phone = $1 AND session_date = $2
     AND status IN ('started','receiving') LIMIT 1`,
    [owner_phone, session_date]
  );
  return rows[0] || null;
}

/** Any started/receiving session for this WhatsApp number (last-10 match). */
async function getAnyActiveSessionForOwner(ownerPhone) {
  const key = phoneMatchKey(ownerPhone);
  if (!key) return null;
  const { rows } = await pool.query(
    `SELECT * FROM sessions
     WHERE status IN ('started','receiving')
       AND (
         CASE
           WHEN length(regexp_replace(owner_phone, '\\D', '', 'g')) >= 10
             THEN right(regexp_replace(owner_phone, '\\D', '', 'g'), 10)
           ELSE regexp_replace(owner_phone, '\\D', '', 'g')
         END
       ) = $1
     ORDER BY created_at DESC
     LIMIT 1`,
    [key]
  );
  return rows[0] || null;
}

function pickPhoneKey(phone) {
  return phoneMatchKey(phone) || String(phone || "").trim();
}

async function setWhatsappPick(phone, groupCode) {
  const key = pickPhoneKey(phone);
  if (!key) return;
  await pool.query(
    `INSERT INTO whatsapp_picks (phone, group_code, updated_at)
     VALUES ($1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT (phone) DO UPDATE
       SET group_code = EXCLUDED.group_code,
           updated_at = CURRENT_TIMESTAMP`,
    [key, String(groupCode || "").toUpperCase()]
  );
}

async function getWhatsappPick(phone) {
  const key = pickPhoneKey(phone);
  if (!key) return null;
  const { rows } = await pool.query(
    "SELECT phone, group_code, updated_at FROM whatsapp_picks WHERE phone = $1 LIMIT 1",
    [key]
  );
  return rows[0] || null;
}

async function clearWhatsappPick(phone) {
  const key = pickPhoneKey(phone);
  if (!key) return;
  await pool.query("DELETE FROM whatsapp_picks WHERE phone = $1", [key]);
}

async function getSessionByKey(group_code, slot, session_date) {
  const { rows } = await pool.query(
    `SELECT * FROM sessions WHERE group_code = $1 AND slot = $2 AND session_date = $3
     AND status IN ('started','receiving') LIMIT 1`,
    [group_code, slot, session_date]
  );
  return rows[0] || null;
}

async function getSessionById(id) {
  const { rows } = await pool.query(
    `SELECT s.*, g.org_id AS org_id, sr.result_4d AS slot_result
     FROM sessions s
     INNER JOIN groups_table g ON g.code = s.group_code
     LEFT JOIN slot_results sr
       ON sr.org_id = g.org_id
      AND sr.result_date = s.session_date
      AND UPPER(sr.slot) = UPPER(s.slot)
     WHERE s.id = $1`,
    [id]
  );
  return rows[0] || null;
}

async function setSessionBillImagePath(sessionId, filePath) {
  await pool.query("UPDATE sessions SET bill_image_path = $1 WHERE id = $2", [
    filePath,
    sessionId,
  ]);
}

/** Clears DB path; returns previous filesystem path if any (caller deletes file). */
async function clearSessionBillImage(sessionId) {
  const session = await getSessionById(sessionId);
  if (!session) return null;
  const old = session.bill_image_path;
  await pool.query("UPDATE sessions SET bill_image_path = NULL WHERE id = $1", [sessionId]);
  return old;
}

/** Returns true when a new row was stored, false for a duplicate WhatsApp message id. */
async function addMessage(session_id, content, { waMessageId = null, sentAt = null } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO messages (session_id, content, wa_message_id, sent_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (wa_message_id) WHERE wa_message_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [session_id, content, waMessageId || null, sentAt || null]
  );
  if (!rows.length) return false;
  await pool.query(
    "UPDATE sessions SET message_count = message_count + 1, status = 'receiving' WHERE id = $1 AND status IN ('started','receiving')",
    [session_id]
  );
  return true;
}

async function endSession(session_id, excel_path) {
  await pool.query(
    "UPDATE sessions SET status = 'excel_ready', excel_path = $1, ended_at = NOW() WHERE id = $2",
    [excel_path, session_id]
  );
}

/** Closes an active session and queues its Excel export. Returns the row, or null if it was not active. */
async function markSessionEnding(session_id) {
  const { rows } = await pool.query(
    `UPDATE sessions
     SET status = 'ended', ended_at = NOW(), export_state = 'queued', export_attempts = 0
     WHERE id = $1 AND status IN ('started','receiving')
     RETURNING *`,
    [session_id]
  );
  return rows[0] || null;
}

async function completeExport(session_id, excel_path) {
  await pool.query(
    `UPDATE sessions
     SET status = 'excel_ready', excel_path = $1, export_state = 'done',
         ended_at = COALESCE(ended_at, NOW())
     WHERE id = $2`,
    [excel_path, session_id]
  );
}

/** Records a failed export attempt; returns the attempt count so far. */
async function failExport(session_id, maxAttempts) {
  const { rows } = await pool.query(
    `UPDATE sessions
     SET export_attempts = export_attempts + 1,
         export_state = CASE WHEN export_attempts + 1 >= $2 THEN 'failed' ELSE 'queued' END
     WHERE id = $1
     RETURNING export_attempts, export_state`,
    [session_id, maxAttempts]
  );
  return rows[0] || null;
}

async function sessionsPendingExport() {
  const { rows } = await pool.query(
    "SELECT id FROM sessions WHERE export_state = 'queued' ORDER BY ended_at ASC NULLS FIRST, id ASC"
  );
  return rows.map((r) => r.id);
}

async function setSessionAiState(sessionId, { status, jobId, error, started = false, finished = false } = {}) {
  const { rows } = await pool.query(
    `UPDATE sessions SET
       ai_status = COALESCE($2, ai_status),
       ai_job_id = CASE WHEN $3::text IS NULL THEN ai_job_id ELSE $3 END,
       ai_error = CASE WHEN $4::boolean THEN $5 ELSE ai_error END,
       ai_started_at = CASE WHEN $6::boolean THEN NOW() ELSE ai_started_at END,
       ai_finished_at = CASE WHEN $7::boolean THEN NOW() ELSE ai_finished_at END
     WHERE id = $1
     RETURNING *`,
    [
      sessionId,
      status || null,
      jobId == null ? null : String(jobId),
      error !== undefined,
      error == null ? null : String(error).slice(0, 500),
      Boolean(started),
      Boolean(finished),
    ]
  );
  return rows[0] || null;
}

async function sessionsPendingAiProcess() {
  const { rows } = await pool.query(
    `SELECT id FROM sessions
     WHERE status = 'excel_ready'
       AND excel_path IS NOT NULL
       AND model_excel_path IS NULL
       AND model_uploaded_at IS NULL
       AND (
         ai_status IN ('queued', 'running')
         OR (ai_status IS NULL AND ended_at >= NOW() - INTERVAL '24 hours')
       )
     ORDER BY ended_at ASC NULLS FIRST, id ASC`
  );
  return rows.map((r) => r.id);
}

async function getGroupOrgId(group_code) {
  const { rows } = await pool.query("SELECT org_id FROM groups_table WHERE code = $1", [group_code]);
  return rows[0]?.org_id ?? null;
}

/** Stores a raw webhook message. Returns the inbox row, or null when the WhatsApp id was already stored. */
async function inboxInsert({ waMessageId = null, sender = "", payload }) {
  const { rows } = await pool.query(
    `INSERT INTO webhook_inbox (wa_message_id, sender, payload)
     VALUES ($1, $2, $3)
     ON CONFLICT (wa_message_id) WHERE wa_message_id IS NOT NULL DO NOTHING
     RETURNING *`,
    [waMessageId || null, String(sender || ""), JSON.stringify(payload)]
  );
  return rows[0] || null;
}

async function inboxMarkProcessed(id, error = null) {
  if (error) {
    await pool.query(
      `UPDATE webhook_inbox
       SET attempts = attempts + 1, last_error = $2,
           processed_at = CASE WHEN attempts + 1 >= 3 THEN NOW() ELSE NULL END
       WHERE id = $1`,
      [id, String(error).slice(0, 1000)]
    );
    return;
  }
  await pool.query(
    "UPDATE webhook_inbox SET processed_at = NOW(), attempts = attempts + 1, last_error = NULL WHERE id = $1",
    [id]
  );
}

async function inboxPending() {
  const { rows } = await pool.query(
    "SELECT * FROM webhook_inbox WHERE processed_at IS NULL ORDER BY id ASC"
  );
  return rows;
}

async function inboxPrune(days = 7) {
  const { rowCount } = await pool.query(
    `DELETE FROM webhook_inbox
     WHERE processed_at IS NOT NULL AND processed_at < NOW() - ($1 || ' days')::interval`,
    [String(days)]
  );
  return rowCount;
}

async function getSessions(date, orgId = null) {
  let sql = `
    SELECT s.*, g.org_id AS org_id, sr.result_4d AS slot_result
    FROM sessions s
    INNER JOIN groups_table g ON g.code = s.group_code
    LEFT JOIN slot_results sr
      ON sr.org_id = g.org_id
     AND sr.result_date = s.session_date
     AND UPPER(sr.slot) = UPPER(s.slot)
    WHERE 1=1`;
  const params = [];
  if (date) {
    params.push(date);
    sql += ` AND s.session_date = $${params.length}`;
  }
  sql += orgFilter("g", orgId, params);
  sql += " ORDER BY s.created_at DESC";
  const { rows } = await pool.query(sql, params);
  return rows;
}

async function getMessages(session_id) {
  const { rows } = await pool.query(
    "SELECT * FROM messages WHERE session_id = $1 ORDER BY COALESCE(sent_at, received_at) ASC, id ASC",
    [session_id]
  );
  return rows;
}

async function getTodaySessionForGroup(group_code, session_date) {
  const { rows } = await pool.query(
    `SELECT * FROM sessions WHERE group_code = $1 AND session_date = $2
     ORDER BY created_at DESC LIMIT 1`,
    [group_code, session_date]
  );
  return rows[0] || null;
}

async function getSessionsByGroup(group_code) {
  const { rows } = await pool.query(
    `SELECT s.*, g.org_id AS org_id, sr.result_4d AS slot_result
     FROM sessions s
     INNER JOIN groups_table g ON g.code = s.group_code
     LEFT JOIN slot_results sr
       ON sr.org_id = g.org_id
      AND sr.result_date = s.session_date
      AND UPPER(sr.slot) = UPPER(s.slot)
     WHERE s.group_code = $1
     ORDER BY s.session_date DESC, s.created_at DESC`,
    [group_code]
  );
  return rows;
}

async function getSessionsByDate(session_date, orgId = null) {
  const params = [session_date];
  const filter = orgFilter("g", orgId, params);
  const { rows } = await pool.query(
    `SELECT s.*, g.org_id AS org_id, sr.result_4d AS slot_result
     FROM sessions s
     INNER JOIN groups_table g ON g.code = s.group_code
     LEFT JOIN slot_results sr
       ON sr.org_id = g.org_id
      AND sr.result_date = s.session_date
      AND UPPER(sr.slot) = UPPER(s.slot)
     WHERE s.session_date = $1${filter}
     ORDER BY s.group_code ASC, s.slot ASC`,
    params
  );
  return rows;
}

/** All sessions for one group on a calendar day (multiple slots possible). */
async function getGroupStats(code, session_date) {
  const { rows } = await pool.query(
    `SELECT
        COUNT(*)::int AS total_sessions,
        COUNT(*) FILTER (WHERE status IN ('started','receiving'))::int AS active_sessions,
        COUNT(*) FILTER (WHERE status = 'excel_ready')::int AS excel_ready,
        COALESCE(SUM(message_count),0)::bigint AS total_messages
     FROM sessions
     WHERE group_code = $1 AND session_date = $2`,
    [code, session_date]
  );
  const row = rows[0] || {};
  return {
    code,
    date: session_date,
    totalSessions: row.total_sessions || 0,
    activeSessions: row.active_sessions || 0,
    excelReady: row.excel_ready || 0,
    totalMessages: Number(row.total_messages || 0),
  };
}

async function getSessionsForGroupAndDate(group_code, session_date) {
  const { rows } = await pool.query(
    `SELECT s.*, g.org_id AS org_id, sr.result_4d AS slot_result
     FROM sessions s
     INNER JOIN groups_table g ON g.code = s.group_code
     LEFT JOIN slot_results sr
       ON sr.org_id = g.org_id
      AND sr.result_date = s.session_date
      AND UPPER(sr.slot) = UPPER(s.slot)
     WHERE s.group_code = $1 AND s.session_date = $2::date
     ORDER BY s.slot ASC, s.created_at DESC`,
    [group_code, session_date]
  );
  return rows;
}

async function getDashboardStats(session_date, orgId = null) {
  const gParams = [];
  const gWhere = orgId == null ? "" : "WHERE org_id = $1";
  if (orgId != null) gParams.push(orgId);
  const { rows: groupCount } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM groups_table ${gWhere}`,
    gParams
  );
  const scoped = (extra) => {
    const params = [session_date];
    const filter = orgFilter("g", orgId, params);
    return {
      sql: `FROM sessions s INNER JOIN groups_table g ON g.code = s.group_code
            WHERE s.session_date = $1${filter}${extra}`,
      params,
    };
  };
  const a = scoped(" AND s.status IN ('started','receiving')");
  const { rows: activeSessions } = await pool.query(`SELECT COUNT(*)::int AS count ${a.sql}`, a.params);
  const e = scoped(" AND s.status = 'excel_ready'");
  const { rows: endedToday } = await pool.query(`SELECT COUNT(*)::int AS count ${e.sql}`, e.params);
  const m = scoped("");
  const { rows: totalMessages } = await pool.query(
    `SELECT COALESCE(SUM(s.message_count),0)::bigint AS count ${m.sql}`,
    m.params
  );
  return {
    totalGroups: groupCount[0].count,
    activeSessions: activeSessions[0].count,
    endedToday: endedToday[0].count,
    totalMessagesToday: Number(totalMessages[0].count),
  };
}

async function getDashboardStatsForAgent(agentId, session_date) {
  const { rows: groupCount } = await pool.query(
    "SELECT COUNT(*)::int AS count FROM group_agents WHERE agent_id = $1",
    [agentId]
  );
  const { rows: activeSessions } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM sessions s
     INNER JOIN group_agents ga ON ga.group_code = s.group_code AND ga.agent_id = $1
     WHERE s.session_date = $2 AND s.status IN ('started','receiving')`,
    [agentId, session_date]
  );
  const { rows: endedToday } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM sessions s
     INNER JOIN group_agents ga ON ga.group_code = s.group_code AND ga.agent_id = $1
     WHERE s.session_date = $2 AND s.status = 'excel_ready'`,
    [agentId, session_date]
  );
  const { rows: totalMessages } = await pool.query(
    `SELECT COALESCE(SUM(s.message_count),0)::bigint AS count FROM sessions s
     INNER JOIN group_agents ga ON ga.group_code = s.group_code AND ga.agent_id = $1
     WHERE s.session_date = $2`,
    [agentId, session_date]
  );
  return {
    totalGroups: groupCount[0].count,
    activeSessions: activeSessions[0].count,
    endedToday: endedToday[0].count,
    totalMessagesToday: Number(totalMessages[0].count),
  };
}

async function getSessionsForAgent(agentId, date) {
  if (date) {
    const { rows } = await pool.query(
      `SELECT s.*, g.org_id AS org_id, sr.result_4d AS slot_result
       FROM sessions s
       INNER JOIN group_agents ga ON ga.group_code = s.group_code AND ga.agent_id = $1
       INNER JOIN groups_table g ON g.code = s.group_code
       LEFT JOIN slot_results sr
         ON sr.org_id = g.org_id
        AND sr.result_date = s.session_date
        AND UPPER(sr.slot) = UPPER(s.slot)
       WHERE s.session_date = $2::date
       ORDER BY s.created_at DESC`,
      [agentId, date]
    );
    return rows;
  }
  const { rows } = await pool.query(
    `SELECT s.*, g.org_id AS org_id, sr.result_4d AS slot_result
     FROM sessions s
     INNER JOIN group_agents ga ON ga.group_code = s.group_code AND ga.agent_id = $1
     INNER JOIN groups_table g ON g.code = s.group_code
     LEFT JOIN slot_results sr
       ON sr.org_id = g.org_id
      AND sr.result_date = s.session_date
      AND UPPER(sr.slot) = UPPER(s.slot)
     ORDER BY s.created_at DESC`,
    [agentId]
  );
  return rows;
}

async function agentCanAccessGroup(agentId, groupCode) {
  const { rows } = await pool.query(
    "SELECT 1 FROM group_agents WHERE agent_id = $1 AND group_code = $2 LIMIT 1",
    [agentId, groupCode]
  );
  return rows.length > 0;
}

async function managerCanAccessGroup(managerId, groupCode) {
  const { rows } = await pool.query(
    "SELECT 1 FROM group_managers WHERE manager_id = $1 AND group_code = $2 LIMIT 1",
    [managerId, groupCode]
  );
  return rows.length > 0;
}

async function getDashboardStatsForManager(managerId, session_date) {
  const { rows: groupCount } = await pool.query(
    "SELECT COUNT(*)::int AS count FROM group_managers WHERE manager_id = $1",
    [managerId]
  );
  const { rows: activeSessions } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM sessions s
     INNER JOIN group_managers gm ON gm.group_code = s.group_code AND gm.manager_id = $1
     WHERE s.session_date = $2 AND s.status IN ('started','receiving')`,
    [managerId, session_date]
  );
  const { rows: endedToday } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM sessions s
     INNER JOIN group_managers gm ON gm.group_code = s.group_code AND gm.manager_id = $1
     WHERE s.session_date = $2 AND s.status = 'excel_ready'`,
    [managerId, session_date]
  );
  const { rows: totalMessages } = await pool.query(
    `SELECT COALESCE(SUM(s.message_count),0)::bigint AS count FROM sessions s
     INNER JOIN group_managers gm ON gm.group_code = s.group_code AND gm.manager_id = $1
     WHERE s.session_date = $2`,
    [managerId, session_date]
  );
  return {
    totalGroups: groupCount[0].count,
    activeSessions: activeSessions[0].count,
    endedToday: endedToday[0].count,
    totalMessagesToday: Number(totalMessages[0].count),
  };
}

async function getSessionsForManager(managerId, date) {
  if (date) {
    const { rows } = await pool.query(
      `SELECT s.*, g.org_id AS org_id, sr.result_4d AS slot_result
       FROM sessions s
       INNER JOIN group_managers gm ON gm.group_code = s.group_code AND gm.manager_id = $1
       INNER JOIN groups_table g ON g.code = s.group_code
       LEFT JOIN slot_results sr
         ON sr.org_id = g.org_id
        AND sr.result_date = s.session_date
        AND UPPER(sr.slot) = UPPER(s.slot)
       WHERE s.session_date = $2::date
       ORDER BY s.created_at DESC`,
      [managerId, date]
    );
    return rows;
  }
  const { rows } = await pool.query(
    `SELECT s.*, g.org_id AS org_id, sr.result_4d AS slot_result
     FROM sessions s
     INNER JOIN group_managers gm ON gm.group_code = s.group_code AND gm.manager_id = $1
     INNER JOIN groups_table g ON g.code = s.group_code
     LEFT JOIN slot_results sr
       ON sr.org_id = g.org_id
      AND sr.result_date = s.session_date
      AND UPPER(sr.slot) = UPPER(s.slot)
     ORDER BY s.created_at DESC`,
    [managerId]
  );
  return rows;
}

/** Daily excel_ready / ended counts for charts; optionally scoped by agent or manager. */
/** SQL fragment (starting with AND) limiting sessions `s` to the caller's scope. */
function sessionScopeSql({ agentId = null, managerId = null, orgId = null } = {}, params) {
  if (agentId != null) {
    params.push(agentId);
    return `AND EXISTS (SELECT 1 FROM group_agents ga
      WHERE ga.group_code = s.group_code AND ga.agent_id = $${params.length})`;
  }
  if (managerId != null) {
    params.push(managerId);
    return `AND EXISTS (SELECT 1 FROM group_managers gm
      WHERE gm.group_code = s.group_code AND gm.manager_id = $${params.length})`;
  }
  if (orgId != null) {
    params.push(orgId);
    return `AND EXISTS (SELECT 1 FROM groups_table gt
      WHERE gt.code = s.group_code AND gt.org_id = $${params.length})`;
  }
  return "";
}

async function getDashboardSeries(days = 7, scope = {}) {
  const n = Math.min(Math.max(Number(days) || 7, 1), 30);
  const params = [n];
  const scopeFilter = sessionScopeSql(scope, params);
  const { rows } = await pool.query(
    `
    WITH days AS (
      SELECT ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - (gs.i || ' days')::interval)::date AS d
      FROM generate_series(0, $1::int - 1) AS gs(i)
    )
    SELECT days.d::text AS date,
      COALESCE(SUM(CASE WHEN s.status = 'excel_ready' THEN 1 ELSE 0 END), 0)::int AS excel_ready,
      COALESCE(SUM(CASE WHEN s.status IN ('started','receiving') THEN 1 ELSE 0 END), 0)::int AS active,
      COALESCE(SUM(s.message_count), 0)::bigint AS messages
    FROM days
    LEFT JOIN sessions s ON s.session_date = days.d ${scopeFilter}
    GROUP BY days.d
    ORDER BY days.d ASC
  `,
    params
  );
  return rows.map((r) => ({
    date: r.date,
    excel_ready: Number(r.excel_ready),
    active: Number(r.active),
    messages: Number(r.messages),
  }));
}

async function getTodayStatusMix(scope = {}) {
  const session_date = (
    await pool.query(`SELECT (NOW() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)
  ).rows[0].d;
  const params = [session_date];
  const scopeFilter = sessionScopeSql(scope, params);
  const { rows } = await pool.query(
    `
    SELECT s.status, COUNT(*)::int AS count
    FROM sessions s
    WHERE s.session_date = $1::date ${scopeFilter}
    GROUP BY s.status
  `,
    params
  );
  const mix = { idle: 0, started: 0, receiving: 0, ended: 0, excel_ready: 0 };
  for (const r of rows) {
    if (Object.prototype.hasOwnProperty.call(mix, r.status)) mix[r.status] = r.count;
  }
  return { date: session_date, ...mix, active: (mix.started || 0) + (mix.receiving || 0) };
}

async function getMessagesByGroup(session_date, scope = {}) {
  const params = [session_date];
  const scopeFilter = sessionScopeSql(scope, params);
  const { rows } = await pool.query(
    `
    SELECT s.group_code AS code,
      COALESCE(SUM(s.message_count), 0)::bigint AS messages,
      COUNT(*)::int AS sessions,
      COALESCE(SUM(CASE WHEN s.status = 'excel_ready' THEN 1 ELSE 0 END), 0)::int AS excel_ready
    FROM sessions s
    WHERE s.session_date = $1::date ${scopeFilter}
    GROUP BY s.group_code
    ORDER BY messages DESC, s.group_code ASC
  `,
    params
  );
  return rows.map((r) => ({
    code: r.code,
    messages: Number(r.messages),
    sessions: Number(r.sessions),
    excel_ready: Number(r.excel_ready),
  }));
}

async function managersCanEditGroups(orgId = DEFAULT_ORG_ID) {
  const { rows } = await pool.query(
    "SELECT managers_can_edit_groups FROM organizations WHERE id = $1",
    [orgId]
  );
  return Boolean(rows[0]?.managers_can_edit_groups);
}

async function setManagersCanEditGroups(orgId, enabled) {
  await pool.query(
    `UPDATE organizations
     SET managers_can_edit_groups = $1,
         role_permissions = jsonb_set(
           COALESCE(role_permissions, '{}'::jsonb),
           '{manager}',
           COALESCE(role_permissions->'manager', '{}'::jsonb) || jsonb_build_object('edit_groups', $1::boolean)
         )
     WHERE id = $2`,
    [Boolean(enabled), orgId]
  );
}

async function getParseflowIntegration(orgId) {
  const { rows } = await pool.query(
    "SELECT parseflow_api_key, parseflow_connected_at FROM org_integrations WHERE org_id = $1",
    [orgId]
  );
  const row = rows[0];
  if (!row?.parseflow_api_key) return null;
  return { apiKey: row.parseflow_api_key, connectedAt: row.parseflow_connected_at };
}

async function setParseflowApiKey(orgId, apiKey) {
  await pool.query(
    `INSERT INTO org_integrations (org_id, parseflow_api_key, parseflow_connected_at, updated_at)
     VALUES ($1, $2, NOW(), NOW())
     ON CONFLICT (org_id) DO UPDATE
       SET parseflow_api_key = EXCLUDED.parseflow_api_key,
           parseflow_connected_at = NOW(),
           updated_at = NOW()`,
    [orgId, apiKey]
  );
}

async function clearParseflowApiKey(orgId) {
  await pool.query(
    `UPDATE org_integrations
     SET parseflow_api_key = NULL, parseflow_connected_at = NULL, updated_at = NOW()
     WHERE org_id = $1`,
    [orgId]
  );
}

async function getCreditAlertLimits(orgId) {
  const { rows } = await pool.query("SELECT credit_alert_limits FROM org_integrations WHERE org_id = $1", [orgId]);
  return rows[0]?.credit_alert_limits ?? null;
}

async function setCreditAlertLimits(orgId, limits) {
  await pool.query(
    `INSERT INTO org_integrations (org_id, credit_alert_limits, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (org_id) DO UPDATE SET credit_alert_limits = EXCLUDED.credit_alert_limits, updated_at = NOW()`,
    [orgId, limits]
  );
}

async function getCreditCharge(sessionId) {
  const { rows } = await pool.query(
    `SELECT session_id AS "sessionId", messages, credits, idempotency_key AS "idempotencyKey", status
     FROM parseflow_charges WHERE session_id = $1`,
    [sessionId]
  );
  return rows[0] || null;
}

async function reserveCreditCharge({ orgId, sessionId, messages, credits }) {
  await pool.query(
    `INSERT INTO parseflow_charges (session_id, org_id, messages, credits, idempotency_key)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (session_id) DO NOTHING`,
    [sessionId, orgId, messages, credits, `bm-${require("crypto").randomUUID()}`]
  );
  return getCreditCharge(sessionId);
}

async function releaseCreditCharge(sessionId) {
  await pool.query("DELETE FROM parseflow_charges WHERE session_id = $1 AND status = 'pending'", [sessionId]);
}

// Only read when the server runs with the automated-test bypass.
async function setCreditTestEnforcement(orgId, on) {
  await pool.query("ALTER TABLE org_integrations ADD COLUMN IF NOT EXISTS test_enforce BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query(
    `INSERT INTO org_integrations (org_id, test_enforce) VALUES ($1, $2)
     ON CONFLICT (org_id) DO UPDATE SET test_enforce = EXCLUDED.test_enforce`,
    [orgId, on]
  );
}

async function getCreditTestEnforcement(orgId) {
  const { rows } = await pool.query("SELECT to_jsonb(o)->>'test_enforce' AS on FROM org_integrations o WHERE org_id = $1", [orgId]);
  return rows[0]?.on === "true";
}

async function completeCreditCharge(sessionId, ref) {
  await pool.query(
    "UPDATE parseflow_charges SET status = 'charged', parseflow_ref = $2, charged_at = NOW() WHERE session_id = $1",
    [sessionId, ref]
  );
}

async function getRolePermissions(orgId = DEFAULT_ORG_ID) {
  const { rows } = await pool.query(
    "SELECT role_permissions, managers_can_edit_groups FROM organizations WHERE id = $1",
    [orgId]
  );
  return resolveRolePermissions(rows[0]?.role_permissions, Boolean(rows[0]?.managers_can_edit_groups));
}

/** Merges a validated `{ manager: {...}, agent: {...} }` patch atomically. */
async function updateRolePermissions(orgId, patch) {
  const managerPatch = patch.manager || {};
  const agentPatch = patch.agent || {};
  const editGroups = typeof managerPatch.edit_groups === "boolean" ? managerPatch.edit_groups : null;
  await pool.query(
    `UPDATE organizations
     SET role_permissions = jsonb_build_object(
           'manager', COALESCE(role_permissions->'manager', '{}'::jsonb) || $1::jsonb,
           'agent', COALESCE(role_permissions->'agent', '{}'::jsonb) || $2::jsonb
         ),
         managers_can_edit_groups = COALESCE($3::boolean, managers_can_edit_groups)
     WHERE id = $4`,
    [JSON.stringify(managerPatch), JSON.stringify(agentPatch), editGroups, orgId]
  );
  return getRolePermissions(orgId);
}

// Custom roles (users of these roles sign in through the manager portal)
const MAX_CUSTOM_ROLES = 20;
const mapCustomRole = (r) =>
  r && { id: r.id, name: r.name, permissions: resolveCustomRolePermissions(r.permissions), userCount: r.user_count || 0 };
const CUSTOM_ROLE_SELECT = `SELECT r.*, (SELECT COUNT(*)::int FROM managers m WHERE m.custom_role_id = r.id) AS user_count FROM custom_roles r`;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
function roleWriteError(err) {
  return err.code === "23505" ? httpError(409, "A role with that name already exists") : err;
}

async function listCustomRoles(orgId) {
  const { rows } = await pool.query(`${CUSTOM_ROLE_SELECT} WHERE r.org_id = $1 ORDER BY r.id`, [orgId]);
  return rows.map(mapCustomRole);
}

async function getCustomRole(orgId, id) {
  const { rows } = await pool.query(`${CUSTOM_ROLE_SELECT} WHERE r.org_id = $1 AND r.id = $2`, [orgId, id]);
  return mapCustomRole(rows[0]) || null;
}

async function createCustomRole(orgId, name, patch = {}) {
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    const { rows: org } = await conn.query(
      "SELECT role_permissions, managers_can_edit_groups FROM organizations WHERE id = $1 FOR UPDATE", [orgId]);
    const { rows: c } = await conn.query("SELECT COUNT(*)::int AS n FROM custom_roles WHERE org_id = $1", [orgId]);
    if (c[0].n >= MAX_CUSTOM_ROLES) throw httpError(400, `You can create at most ${MAX_CUSTOM_ROLES} custom roles`);
    const base = resolveRolePermissions(org[0]?.role_permissions, Boolean(org[0]?.managers_can_edit_groups)).manager;
    const { rows } = await conn.query(
      "INSERT INTO custom_roles (org_id, name, permissions) VALUES ($1, $2, $3::jsonb) RETURNING *",
      [orgId, name, JSON.stringify({ ...base, ...patch })]);
    await conn.query("COMMIT");
    return mapCustomRole(rows[0]);
  } catch (err) {
    await conn.query("ROLLBACK");
    throw roleWriteError(err);
  } finally {
    conn.release();
  }
}

async function updateCustomRole(orgId, id, { name = null, patch = {} }) {
  try {
    const { rowCount } = await pool.query(
      `UPDATE custom_roles SET name = COALESCE($3, name), permissions = permissions || $4::jsonb, updated_at = NOW()
       WHERE org_id = $1 AND id = $2`, [orgId, id, name, JSON.stringify(patch)]);
    return rowCount ? getCustomRole(orgId, id) : null;
  } catch (err) {
    throw roleWriteError(err);
  }
}

async function deleteCustomRole(orgId, id) {
  try {
    const { rowCount } = await pool.query("DELETE FROM custom_roles WHERE org_id = $1 AND id = $2", [orgId, id]);
    return rowCount > 0;
  } catch (err) {
    if (err.code === "23503" || err.code === "23001") throw httpError(409, "This role is still assigned. Move its users to another role first.");
    throw err;
  }
}

async function setManagerRole(orgId, managerId, roleId) {
  try {
    const { rowCount } = await pool.query(
      "UPDATE managers SET custom_role_id = $3 WHERE org_id = $1 AND id = $2", [orgId, managerId, roleId]);
    return rowCount ? getManagerById(managerId) : null;
  } catch (err) {
    if (err.code === "23503") throw httpError(404, "Role not found");
    throw err;
  }
}

// Agents
async function listAgents(orgId = null) {
  const params = [];
  const where = orgId == null ? "" : "WHERE org_id = $1";
  if (orgId != null) params.push(orgId);
  const { rows } = await pool.query(
    `SELECT id, phone, username, org_id, created_at FROM agents ${where} ORDER BY id ASC`,
    params
  );
  return rows;
}

async function createAgent(phone, passwordHash, username, orgId = DEFAULT_ORG_ID) {
  const { rows } = await pool.query(
    "INSERT INTO agents (phone, password_hash, username, org_id) VALUES ($1, $2, $3, $4) RETURNING id, phone, username, org_id, created_at",
    [phone, passwordHash, username, orgId]
  );
  return rows[0];
}

async function getAgentById(id) {
  const { rows } = await pool.query(
    "SELECT id, phone, username, org_id, created_at FROM agents WHERE id = $1",
    [id]
  );
  return rows[0] || null;
}

async function getAgentByUsername(username) {
  const key = String(username || "")
    .trim()
    .toLowerCase();
  if (!key) return null;
  const { rows } = await pool.query(
    "SELECT * FROM agents WHERE LOWER(username) = $1 LIMIT 1",
    [key]
  );
  return rows[0] || null;
}

async function getAgentByPhoneDigits(phoneDigits) {
  const key = phoneMatchKey(phoneDigits);
  if (!key) return null;
  const { rows } = await pool.query(
    `SELECT * FROM agents WHERE (${PHONE_MATCH_SQL}) = $1 ORDER BY id ASC`,
    [key]
  );
  if (rows.length > 1) {
    console.warn("Multiple agents share the same last-10 phone digits:", key);
  }
  return rows[0] || null;
}

async function getAgentBySessionToken(token) {
  if (!token) return null;
  const { rows } = await pool.query(
    "SELECT id, phone, username, org_id, created_at FROM agents WHERE session_token = $1 LIMIT 1",
    [token]
  );
  return rows[0] || null;
}

async function getAgentWithHash(id) {
  const { rows } = await pool.query("SELECT * FROM agents WHERE id = $1", [id]);
  return rows[0] || null;
}

async function setAgentSessionToken(agentId, token) {
  await pool.query("UPDATE agents SET session_token = $1 WHERE id = $2", [token, agentId]);
}

async function clearAgentSessionToken(agentId) {
  await pool.query("UPDATE agents SET session_token = NULL WHERE id = $1", [agentId]);
}

async function updateAgentPassword(agentId, passwordHash) {
  await pool.query("UPDATE agents SET password_hash = $1, session_token = NULL WHERE id = $2", [
    passwordHash,
    agentId,
  ]);
}

async function deleteAgent(id) {
  await pool.query("DELETE FROM agents WHERE id = $1", [id]);
}

// Managers
async function listManagers(orgId = null) {
  const params = [];
  const where = orgId == null ? "" : "WHERE org_id = $1";
  if (orgId != null) params.push(orgId);
  const { rows } = await pool.query(
    `SELECT id, phone, username, org_id, created_at, custom_role_id FROM managers ${where} ORDER BY id ASC`,
    params
  );
  return rows;
}

async function createManager(phone, passwordHash, username, orgId = DEFAULT_ORG_ID, customRoleId = null) {
  const { rows } = await pool.query(
    "INSERT INTO managers (phone, password_hash, username, org_id, custom_role_id) VALUES ($1, $2, $3, $4, $5) RETURNING id, phone, username, org_id, created_at, custom_role_id",
    [phone, passwordHash, username, orgId, customRoleId]
  );
  return rows[0];
}

async function getManagerById(id) {
  const { rows } = await pool.query(
    "SELECT id, phone, username, org_id, created_at, custom_role_id FROM managers WHERE id = $1",
    [id]
  );
  return rows[0] || null;
}

async function getManagerByUsername(username) {
  const key = String(username || "")
    .trim()
    .toLowerCase();
  if (!key) return null;
  const { rows } = await pool.query(
    "SELECT * FROM managers WHERE LOWER(username) = $1 LIMIT 1",
    [key]
  );
  return rows[0] || null;
}

async function getManagerByPhoneDigits(phoneDigits) {
  const key = phoneMatchKey(phoneDigits);
  if (!key) return null;
  const { rows } = await pool.query(
    `SELECT * FROM managers WHERE (${PHONE_MATCH_SQL}) = $1 ORDER BY id ASC`,
    [key]
  );
  if (rows.length > 1) {
    console.warn("Multiple managers share the same last-10 phone digits:", key);
  }
  return rows[0] || null;
}

async function getManagerBySessionToken(token) {
  if (!token) return null;
  const { rows } = await pool.query(
    `SELECT m.id, m.phone, m.username, m.org_id, m.created_at, m.custom_role_id,
      r.name AS custom_role_name, r.permissions AS custom_permissions
     FROM managers m LEFT JOIN custom_roles r ON r.id = m.custom_role_id AND r.org_id = m.org_id
     WHERE m.session_token = $1 LIMIT 1`,
    [token]
  );
  return rows[0] || null;
}

async function getManagerWithHash(id) {
  const { rows } = await pool.query("SELECT * FROM managers WHERE id = $1", [id]);
  return rows[0] || null;
}

async function setManagerSessionToken(managerId, token) {
  await pool.query("UPDATE managers SET session_token = $1 WHERE id = $2", [token, managerId]);
}

async function clearManagerSessionToken(managerId) {
  await pool.query("UPDATE managers SET session_token = NULL WHERE id = $1", [managerId]);
}

async function updateManagerPassword(managerId, passwordHash) {
  await pool.query(
    "UPDATE managers SET password_hash = $1, session_token = NULL WHERE id = $2",
    [passwordHash, managerId]
  );
}

async function deleteManager(id) {
  await pool.query("DELETE FROM managers WHERE id = $1", [id]);
}

// Settings
async function getSetting(key) {
  const { rows } = await pool.query("SELECT value FROM settings WHERE key = $1", [key]);
  return rows.length ? rows[0].value : null;
}

async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, value]
  );
}

// Reset
async function resetDatabase() {
  const conn = await pool.connect();
  try {
    await conn.query(
      "TRUNCATE session_si_items, slot_results, messages, sessions, group_managers, group_agents, managers, custom_roles, agents, groups_table RESTART IDENTITY CASCADE"
    );
  } finally {
    conn.release();
  }
}

/** Session ids + bill paths of an org, so callers can delete files before resetOrgData. */
async function getOrgSessionFiles(orgId) {
  const { rows } = await pool.query(
    `SELECT s.id, s.group_code, s.session_date::text AS session_date, s.slot,
       s.bill_image_path, s.excel_path, s.model_excel_path, s.validated_excel_path
     FROM sessions s INNER JOIN groups_table g ON g.code = s.group_code
     WHERE g.org_id = $1`,
    [orgId]
  );
  return rows;
}

async function resetOrgData(orgId) {
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    await lockBillingTx(conn, orgId);
    await conn.query("DELETE FROM slot_results WHERE org_id = $1", [orgId]);
    await conn.query("DELETE FROM rate_configs WHERE org_id = $1", [orgId]);
    await conn.query(
      `INSERT INTO rate_configs (org_id, group_code, rates, prizes)
       VALUES ($1, NULL, $2::jsonb, $3::jsonb)`,
      [orgId, JSON.stringify(DEFAULT_RATE_CONFIG.rates), JSON.stringify(DEFAULT_RATE_CONFIG.prizes)]
    );
    await conn.query("DELETE FROM groups_table WHERE org_id = $1", [orgId]);
    await conn.query("DELETE FROM agents WHERE org_id = $1", [orgId]);
    await conn.query("DELETE FROM managers WHERE org_id = $1", [orgId]);
    await conn.query("DELETE FROM custom_roles WHERE org_id = $1", [orgId]);
    await conn.query(
      "UPDATE organizations SET managers_can_edit_groups = FALSE, role_permissions = '{}'::jsonb WHERE id = $1",
      [orgId]
    );
    await conn.query("COMMIT");
  } catch (err) {
    await conn.query("ROLLBACK");
    throw err;
  } finally {
    conn.release();
  }
}

// Organizations
async function getOrganization(id) {
  const { rows } = await pool.query(
    `SELECT o.*, p.name AS plan_name, p.message_limit, p.max_groups, p.max_agents,
       p.price_monthly, p.currency
     FROM organizations o LEFT JOIN plans p ON p.id = o.plan_id
     WHERE o.id = $1`,
    [id]
  );
  return rows[0] || null;
}

async function listOrganizationsWithUsage() {
  const { rows } = await pool.query(`
    WITH month_start AS (
      SELECT date_trunc('month', (NOW() AT TIME ZONE 'Asia/Kolkata'))::date AS d
    )
    SELECT o.id, o.name, o.slug, o.status, o.plan_id, o.created_at,
      p.name AS plan_name, p.message_limit, p.price_monthly, p.currency,
      (SELECT COUNT(*)::int FROM groups_table g WHERE g.org_id = o.id) AS groups,
      (SELECT COUNT(*)::int FROM agents a WHERE a.org_id = o.id) AS agents,
      (SELECT COUNT(*)::int FROM managers m WHERE m.org_id = o.id) AS managers,
      (SELECT COALESCE(SUM(s.message_count),0)::bigint FROM sessions s
         INNER JOIN groups_table g ON g.code = s.group_code
         WHERE g.org_id = o.id) AS messages_total,
      (SELECT COALESCE(SUM(s.message_count),0)::bigint FROM sessions s
         INNER JOIN groups_table g ON g.code = s.group_code
         WHERE g.org_id = o.id AND s.session_date >= (SELECT d FROM month_start)) AS messages_month,
      (SELECT ta.username FROM tenant_admins ta WHERE ta.org_id = o.id ORDER BY ta.id LIMIT 1)
        AS admin_username
    FROM organizations o
    LEFT JOIN plans p ON p.id = o.plan_id
    ORDER BY o.id ASC
  `);
  return rows.map((r) => ({
    ...r,
    messages_total: Number(r.messages_total),
    messages_month: Number(r.messages_month),
  }));
}

async function createOrganization({ name, slug, planId = null }) {
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, plan_id) VALUES ($1, $2, $3) RETURNING *`,
    [name, slug, planId]
  );
  const org = rows[0];
  await pool.query(
    `INSERT INTO rate_configs (org_id, group_code, rates, prizes)
     VALUES ($1, NULL, $2::jsonb, $3::jsonb)
     ON CONFLICT DO NOTHING`,
    [org.id, JSON.stringify(DEFAULT_RATE_CONFIG.rates), JSON.stringify(DEFAULT_RATE_CONFIG.prizes)]
  );
  return org;
}

async function updateOrganization(id, { name, status, planId }) {
  const sets = [];
  const params = [];
  if (name !== undefined) {
    params.push(name);
    sets.push(`name = $${params.length}`);
  }
  if (status !== undefined) {
    params.push(status);
    sets.push(`status = $${params.length}`);
  }
  if (planId !== undefined) {
    params.push(planId);
    sets.push(`plan_id = $${params.length}`);
  }
  if (!sets.length) return getOrganization(id);
  params.push(id);
  await pool.query(`UPDATE organizations SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
  return getOrganization(id);
}

async function deleteOrganization(id) {
  await pool.query("DELETE FROM organizations WHERE id = $1", [id]);
}

async function getOrgUsage(orgId) {
  const { rows } = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM groups_table WHERE org_id = $1) AS groups,
       (SELECT COUNT(*)::int FROM agents WHERE org_id = $1) AS agents,
       (SELECT COUNT(*)::int FROM managers WHERE org_id = $1) AS managers,
       (SELECT COALESCE(SUM(s.message_count),0)::bigint FROM sessions s
          INNER JOIN groups_table g ON g.code = s.group_code
          WHERE g.org_id = $1
            AND s.session_date >= date_trunc('month', (NOW() AT TIME ZONE 'Asia/Kolkata'))::date
       ) AS messages_month,
       (SELECT COALESCE(SUM(s.message_count),0)::bigint FROM sessions s
          INNER JOIN groups_table g ON g.code = s.group_code
          WHERE g.org_id = $1) AS messages_total`,
    [orgId]
  );
  const r = rows[0];
  return {
    groups: r.groups,
    agents: r.agents,
    managers: r.managers,
    messages_month: Number(r.messages_month),
    messages_total: Number(r.messages_total),
  };
}

async function getGroupOrgId(code) {
  const { rows } = await pool.query("SELECT org_id FROM groups_table WHERE code = $1", [code]);
  return rows[0]?.org_id ?? null;
}

// Tenant admins
async function getTenantAdminByLogin(identifier) {
  const raw = String(identifier || "").trim();
  if (!raw) return null;
  const { rows } = await pool.query(
    "SELECT * FROM tenant_admins WHERE LOWER(username) = $1 ORDER BY id LIMIT 1",
    [raw.toLowerCase()]
  );
  if (rows[0]) return rows[0];
  const key = phoneMatchKey(raw);
  if (!key) return null;
  const { rows: byPhone } = await pool.query(
    `SELECT * FROM tenant_admins
     WHERE phone <> '' AND (${PHONE_MATCH_SQL}) = $1
     ORDER BY id LIMIT 1`,
    [key]
  );
  return byPhone[0] || null;
}

async function getTenantAdminByUsername(username) {
  const { rows } = await pool.query(
    "SELECT * FROM tenant_admins WHERE LOWER(username) = $1 LIMIT 1",
    [String(username || "").trim().toLowerCase()]
  );
  return rows[0] || null;
}

async function getTenantAdminBySessionToken(token) {
  if (!token) return null;
  const { rows } = await pool.query(
    "SELECT * FROM tenant_admins WHERE session_token = $1 LIMIT 1",
    [token]
  );
  return rows[0] || null;
}

async function getPrimaryTenantAdmin(orgId) {
  const { rows } = await pool.query(
    "SELECT * FROM tenant_admins WHERE org_id = $1 ORDER BY id LIMIT 1",
    [orgId]
  );
  return rows[0] || null;
}

async function createTenantAdmin(orgId, username, phone, passwordHash) {
  const { rows } = await pool.query(
    `INSERT INTO tenant_admins (org_id, username, phone, password_hash)
     VALUES ($1, $2, $3, $4) RETURNING id, org_id, username, phone, created_at`,
    [orgId, String(username).toLowerCase(), phone || "", passwordHash]
  );
  return rows[0];
}

async function updateTenantAdmin(id, { username, phone, passwordHash, sessionToken }) {
  const sets = [];
  const params = [];
  const add = (col, v) => {
    params.push(v);
    sets.push(`${col} = $${params.length}`);
  };
  if (username !== undefined) add("username", String(username).toLowerCase());
  if (phone !== undefined) add("phone", phone);
  if (passwordHash !== undefined) add("password_hash", passwordHash);
  if (sessionToken !== undefined) add("session_token", sessionToken);
  if (!sets.length) return;
  params.push(id);
  await pool.query(`UPDATE tenant_admins SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
}

async function getTenantAdminByPhoneDigits(phoneDigits) {
  const key = phoneMatchKey(phoneDigits);
  if (!key) return null;
  const { rows } = await pool.query(
    `SELECT * FROM tenant_admins WHERE phone <> '' AND (${PHONE_MATCH_SQL}) = $1 ORDER BY id ASC`,
    [key]
  );
  return rows[0] || null;
}

// Super admins
async function getSuperAdminByUsername(username) {
  const { rows } = await pool.query(
    "SELECT * FROM super_admins WHERE LOWER(username) = $1 LIMIT 1",
    [String(username || "").trim().toLowerCase()]
  );
  return rows[0] || null;
}

async function getSuperAdminWithHash(id) {
  const { rows } = await pool.query("SELECT * FROM super_admins WHERE id = $1 LIMIT 1", [id]);
  return rows[0] || null;
}

async function updateSuperAdminCredentials(id, { username, passwordHash, sessionToken }) {
  const sets = [];
  const params = [];
  const add = (col, v) => {
    params.push(v);
    sets.push(`${col} = $${params.length}`);
  };
  if (username !== undefined) add("username", String(username).toLowerCase());
  if (passwordHash !== undefined) add("password_hash", passwordHash);
  if (sessionToken !== undefined) add("session_token", sessionToken);
  if (!sets.length) return;
  params.push(id);
  await pool.query(`UPDATE super_admins SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
}

async function getSuperAdminBySessionToken(token) {
  if (!token) return null;
  const { rows } = await pool.query(
    "SELECT id, username FROM super_admins WHERE session_token = $1 LIMIT 1",
    [token]
  );
  return rows[0] || null;
}

async function setSuperAdminSessionToken(id, token) {
  await pool.query("UPDATE super_admins SET session_token = $1 WHERE id = $2", [token, id]);
}

async function createImpersonationToken(token, orgId, superAdminId, ttlMinutes = 120) {
  await pool.query("DELETE FROM impersonation_tokens WHERE expires_at < NOW()");
  await pool.query(
    `INSERT INTO impersonation_tokens (token, org_id, super_admin_id, expires_at)
     VALUES ($1, $2, $3, NOW() + ($4 || ' minutes')::interval)`,
    [token, orgId, superAdminId, String(ttlMinutes)]
  );
}

async function getImpersonation(token) {
  if (!token) return null;
  const { rows } = await pool.query(
    `SELECT it.org_id, it.super_admin_id, o.name AS org_name, o.status
     FROM impersonation_tokens it INNER JOIN organizations o ON o.id = it.org_id
     WHERE it.token = $1 AND it.expires_at > NOW() LIMIT 1`,
    [token]
  );
  return rows[0] || null;
}

async function deleteImpersonationToken(token) {
  await pool.query("DELETE FROM impersonation_tokens WHERE token = $1", [token]);
}

// Plans
function mapPlan(r) {
  return {
    ...r,
    price_monthly: Number(r.price_monthly),
    features: String(r.features || "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

async function listPlans({ publicOnly = false } = {}) {
  const where = publicOnly ? "WHERE is_public = TRUE AND active = TRUE" : "";
  const { rows } = await pool.query(
    `SELECT * FROM plans ${where} ORDER BY sort_order ASC, id ASC`
  );
  return rows.map(mapPlan);
}

async function getPlan(id) {
  const { rows } = await pool.query("SELECT * FROM plans WHERE id = $1", [id]);
  return rows[0] ? mapPlan(rows[0]) : null;
}

const PLAN_COLUMNS = [
  "name",
  "price_monthly",
  "currency",
  "message_limit",
  "max_groups",
  "max_agents",
  "features",
  "is_public",
  "sort_order",
  "active",
];

async function createPlan(data) {
  const cols = PLAN_COLUMNS.filter((c) => data[c] !== undefined);
  const params = cols.map((c) => data[c]);
  const { rows } = await pool.query(
    `INSERT INTO plans (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})
     RETURNING *`,
    params
  );
  return mapPlan(rows[0]);
}

async function updatePlan(id, data) {
  const cols = PLAN_COLUMNS.filter((c) => data[c] !== undefined);
  if (!cols.length) return getPlan(id);
  const params = cols.map((c) => data[c]);
  params.push(id);
  const { rows } = await pool.query(
    `UPDATE plans SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(", ")}
     WHERE id = $${params.length} RETURNING *`,
    params
  );
  return rows[0] ? mapPlan(rows[0]) : null;
}

async function deletePlan(id) {
  await pool.query("DELETE FROM plans WHERE id = $1", [id]);
}

async function getPlatformOverview() {
  const { rows } = await pool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM organizations) AS orgs,
      (SELECT COUNT(*)::int FROM organizations WHERE status = 'active') AS active_orgs,
      (SELECT COUNT(*)::int FROM groups_table) AS groups,
      (SELECT COUNT(*)::int FROM agents) AS agents,
      (SELECT COUNT(*)::int FROM managers) AS managers,
      (SELECT COUNT(*)::int FROM sessions) AS sessions,
      (SELECT COALESCE(SUM(message_count),0)::bigint FROM sessions) AS messages_total,
      (SELECT COALESCE(SUM(message_count),0)::bigint FROM sessions
         WHERE session_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS messages_today,
      (SELECT COALESCE(SUM(message_count),0)::bigint FROM sessions
         WHERE session_date >= date_trunc('month', (NOW() AT TIME ZONE 'Asia/Kolkata'))::date)
        AS messages_month
  `);
  const r = rows[0];
  return {
    ...r,
    messages_total: Number(r.messages_total),
    messages_today: Number(r.messages_today),
    messages_month: Number(r.messages_month),
  };
}

// --- In-App Billing (SI Validation, Slot Results, Rate Configs, KL Summary) ---

function mapSiItem(r) {
  if (!r) return null;
  return {
    ...r,
    raw_rows: Array.isArray(r.raw_rows) ? r.raw_rows : JSON.parse(r.raw_rows || "[]"),
    approved_rows:
      r.approved_rows == null
        ? null
        : Array.isArray(r.approved_rows)
          ? r.approved_rows
          : JSON.parse(r.approved_rows),
  };
}

async function getSessionSiItems(sessionId) {
  const { rows } = await pool.query(
    "SELECT * FROM session_si_items WHERE session_id = $1 ORDER BY si_no ASC",
    [sessionId]
  );
  return rows.map(mapSiItem);
}

async function getSessionSiItem(sessionId, siNo) {
  const { rows } = await pool.query(
    "SELECT * FROM session_si_items WHERE session_id = $1 AND si_no = $2 LIMIT 1",
    [sessionId, siNo]
  );
  return mapSiItem(rows[0]);
}

/** Serialises rate edits and bill generation per organisation. Always taken before any session row lock. */
async function lockBillingTx(conn, orgId) {
  await conn.query("SELECT pg_advisory_xact_lock(7311, $1::int)", [orgId]);
}

async function withBillingLock(orgId, fn) {
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    await lockBillingTx(conn, orgId);
    const out = await fn(conn);
    await conn.query("COMMIT");
    return out;
  } catch (err) {
    await conn.query("ROLLBACK");
    throw err;
  } finally {
    conn.release();
  }
}

async function lockSessionBillingTx(conn, sessionId) {
  const { rows } = await conn.query(
    "SELECT g.org_id FROM sessions s JOIN groups_table g ON g.code = s.group_code WHERE s.id = $1", [sessionId]);
  const orgId = rows[0]?.org_id ?? null;
  if (orgId != null) await lockBillingTx(conn, orgId);
  return orgId;
}

async function loadRateSet(conn, orgId) {
  const { rows } = await conn.query(
    "SELECT * FROM rate_configs WHERE org_id = $1 ORDER BY group_code NULLS FIRST, group_code ASC", [orgId]);
  const defRow = rows.find((r) => r.group_code === null) || null;
  const defaults = rateCfg.fullConfig(defRow);
  const groups = new Map();
  for (const r of rows) {
    if (r.group_code === null) continue;
    const overrides = r.is_partial
      ? rateCfg.cleanOverrides(r)
      : rateCfg.diffConfig(defaults, rateCfg.fullConfig(r));
    groups.set(r.group_code, { row: r, overrides, effective: rateCfg.applyOverrides(defaults, overrides) });
  }
  return { defRow, defaults, groups };
}

async function migrateLegacyOverridesTx(conn, orgId) {
  const set = await loadRateSet(conn, orgId);
  for (const { row, overrides } of set.groups.values()) {
    if (row.is_partial) continue;
    if (!rateCfg.countOverrides(overrides)) await conn.query("DELETE FROM rate_configs WHERE id = $1", [row.id]);
    else await conn.query("UPDATE rate_configs SET rates = $2::jsonb, prizes = $3::jsonb, is_partial = TRUE WHERE id = $1",
      [row.id, JSON.stringify(overrides.rates), JSON.stringify(overrides.prizes)]);
  }
}

/** Stores the current rates for every generated bill (all SIs approved + draw result) that has none yet. */
async function freezeMissingTx(conn, orgId, { sessionId = null, date = null, slot = null } = {}) {
  const { rows } = await conn.query(
    `SELECT s.id, s.group_code FROM sessions s
     JOIN groups_table g ON g.code = s.group_code
     JOIN slot_results sr ON sr.org_id = g.org_id AND sr.result_date = s.session_date AND UPPER(sr.slot) = UPPER(s.slot)
     WHERE g.org_id = $1
       AND (s.model_excel_path IS NOT NULL OR s.model_uploaded_at IS NOT NULL)
       AND (s.validated_at IS NOT NULL OR s.approved_si = s.total_si)
       AND NOT EXISTS (SELECT 1 FROM session_rate_snapshots x WHERE x.session_id = s.id)
       AND ($2::int IS NULL OR s.id = $2)
       AND ($3::date IS NULL OR s.session_date = $3)
       AND ($4::text IS NULL OR UPPER(s.slot) = $4)`,
    [orgId, sessionId, date, slot]);
  if (!rows.length) return;
  const set = await loadRateSet(conn, orgId);
  for (const r of rows) {
    const cfg = set.groups.get(r.group_code)?.effective || set.defaults;
    await conn.query(
      `INSERT INTO session_rate_snapshots (session_id, rates, prizes) VALUES ($1, $2::jsonb, $3::jsonb)
       ON CONFLICT (session_id) DO NOTHING`, [r.id, JSON.stringify(cfg.rates), JSON.stringify(cfg.prizes)]);
  }
}

async function recomputeSessionSiCountsTx(conn, sessionId, orgId = null) {
  const { rows } = await conn.query(
    `SELECT
       COUNT(*)::int AS total_si,
       COUNT(*) FILTER (WHERE is_approved = TRUE)::int AS approved_si,
       COUNT(*) FILTER (WHERE is_approved = TRUE AND was_edited = TRUE)::int AS edited_si
     FROM session_si_items
     WHERE session_id = $1`,
    [sessionId]
  );
  const totalSi = rows[0]?.total_si || 0;
  const approvedSi = rows[0]?.approved_si || 0;
  const editedSi = rows[0]?.edited_si || 0;
  const { rows: updated } = await conn.query(
    `UPDATE sessions
     SET total_si = $1,
         approved_si = $2,
         edited_si = $3,
         validated_at = CASE
           WHEN model_uploaded_at IS NOT NULL AND $2::int = $1::int
             THEN COALESCE(validated_at, NOW())
           ELSE NULL
         END,
         validated_excel_path = NULL
     WHERE id = $4
     RETURNING *`,
    [totalSi, approvedSi, editedSi, sessionId]
  );
  // Approving or re-uploading regenerates the bill with the current rates.
  await conn.query("DELETE FROM session_rate_snapshots WHERE session_id = $1", [sessionId]);
  if (orgId != null) await freezeMissingTx(conn, orgId, { sessionId });
  return updated[0] || null;
}

/**
 * Replaces SI items for a session when uploading a Model `*_BILL.xlsm`.
 * - `mode: 'reset'` clears all previous approvals (or adopts `resumeLogMap` if present in workbook).
 * - `mode: 'keep_approved'` preserves existing `is_approved = TRUE` rows by `si_no`.
 */
async function replaceSessionSiItems(
  sessionId,
  siBlocks = [],
  { mode = "reset", modelExcelPath = null, resumeLogMap = null, editedLogSet = null, onlyIfMissing = false } = {}
) {
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    const orgId = await lockSessionBillingTx(conn, sessionId);
    await conn.query("SELECT id FROM sessions WHERE id = $1 FOR UPDATE", [sessionId]);
    if (onlyIfMissing) {
      const { rows: current } = await conn.query(
        "SELECT model_excel_path, model_uploaded_at FROM sessions WHERE id = $1",
        [sessionId]
      );
      if (current[0]?.model_excel_path || current[0]?.model_uploaded_at) {
        const err = new Error("MODEL_ALREADY_SAVED");
        err.code = "MODEL_ALREADY_SAVED";
        throw err;
      }
    }

    const preservedMap = new Map();
    if (mode === "keep_approved") {
      const { rows: existing } = await conn.query(
        "SELECT * FROM session_si_items WHERE session_id = $1 AND is_approved = TRUE",
        [sessionId]
      );
      for (const r of existing) {
        preservedMap.set(Number(r.si_no), mapSiItem(r));
      }
    }

    await conn.query("DELETE FROM session_si_items WHERE session_id = $1", [sessionId]);

    for (const b of siBlocks) {
      const siNo = Number(b.si_no);
      const cand = preservedMap.get(siNo);
      const kept =
        cand && String(cand.input_text ?? "") === String(b.input_text ?? "") ? cand : null;
      const resumedRows = !kept && resumeLogMap?.has(siNo) ? resumeLogMap.get(siNo) : null;

      let approvedRows = null;
      let isApproved = false;
      let wasEdited = false;
      let approvedBy = null;
      let approvedAt = null;

      if (kept) {
        approvedRows = kept.approved_rows ?? [];
        isApproved = true;
        wasEdited = Boolean(kept.was_edited);
        approvedBy = kept.approved_by || null;
        approvedAt = kept.approved_at || new Date();
      } else if (resumedRows !== null) {
        approvedRows = resumedRows;
        isApproved = true;
        wasEdited = Boolean(editedLogSet?.has(siNo));
        approvedBy = "excel_resume";
        approvedAt = new Date();
      }

      await conn.query(
        `INSERT INTO session_si_items
           (session_id, si_no, input_text, confidence, raw_rows, approved_rows,
            is_approved, was_edited, has_na, approved_by, approved_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, NOW())`,
        [
          sessionId,
          siNo,
          String(b.input_text ?? ""),
          b.confidence != null ? String(b.confidence) : null,
          JSON.stringify(b.raw_rows || []),
          approvedRows !== null ? JSON.stringify(approvedRows) : null,
          isApproved,
          wasEdited,
          Boolean(b.has_na),
          approvedBy,
          approvedAt,
        ]
      );
    }

    if (modelExcelPath !== null) {
      await conn.query(
        `UPDATE sessions SET model_excel_path = $1, model_uploaded_at = NOW() WHERE id = $2`,
        [modelExcelPath, sessionId]
      );
    }
    const updatedSession = await recomputeSessionSiCountsTx(conn, sessionId, orgId);
    await conn.query("COMMIT");
    return updatedSession;
  } catch (err) {
    await conn.query("ROLLBACK");
    throw err;
  } finally {
    conn.release();
  }
}

async function approveSessionSiItem(sessionId, siNo, { approvedRows = [], wasEdited = false, approvedBy = null, guardReprice = false } = {}) {
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    const orgId = await lockSessionBillingTx(conn, sessionId);
    await conn.query("SELECT id FROM sessions WHERE id = $1 FOR UPDATE", [sessionId]);
    if (guardReprice && orgId != null) {
      const { rows: snap } = await conn.query(
        "SELECT x.rates, x.prizes, s.group_code FROM session_rate_snapshots x JOIN sessions s ON s.id = x.session_id WHERE x.session_id = $1", [sessionId]);
      if (snap[0]) {
        const set = await loadRateSet(conn, orgId);
        if (!rateCfg.sameConfig(snap[0], set.groups.get(snap[0].group_code)?.effective || set.defaults)) {
          const err = httpError(409, "Approving will recalculate this bill with the current rates and prizes.");
          err.reprice = true;
          throw err;
        }
      }
    }
    const { rows } = await conn.query(
      `UPDATE session_si_items
       SET approved_rows = $1::jsonb,
           is_approved = TRUE,
           was_edited = $2::boolean,
           approved_by = $3,
           approved_at = NOW(),
           updated_at = NOW()
       WHERE session_id = $4 AND si_no = $5
       RETURNING *`,
      [JSON.stringify(approvedRows), Boolean(wasEdited), approvedBy, sessionId, siNo]
    );
    if (!rows.length) {
      await conn.query("ROLLBACK");
      return null;
    }
    const session = await recomputeSessionSiCountsTx(conn, sessionId, orgId);
    await conn.query("COMMIT");
    return { item: mapSiItem(rows[0]), session };
  } catch (err) {
    await conn.query("ROLLBACK");
    throw err;
  } finally {
    conn.release();
  }
}

async function setSessionValidatedExcelPath(sessionId, filePath) {
  await pool.query("UPDATE sessions SET validated_excel_path = $1 WHERE id = $2", [
    filePath,
    sessionId,
  ]);
}

async function upsertSlotResult(orgId, resultDate, slot, result4d, updatedBy = null) {
  const cleanSlot = String(slot || "").trim().toUpperCase();
  const cleanRes = String(result4d ?? "").trim();
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    await lockBillingTx(conn, orgId);
    const { rows } = await conn.query(
      `INSERT INTO slot_results (org_id, result_date, slot, result_4d, updated_by, updated_at)
       VALUES ($1, $2::date, $3, $4, $5, NOW())
       ON CONFLICT (org_id, result_date, slot)
       DO UPDATE SET result_4d = EXCLUDED.result_4d,
                     updated_by = EXCLUDED.updated_by,
                     updated_at = NOW()
       RETURNING id, org_id, result_date::text AS result_date, slot, result_4d, updated_by, updated_at`,
      [orgId, resultDate, cleanSlot, cleanRes, updatedBy]
    );
    // Invalidate cached validated .xlsm files for matching org + date + slot so next download has fresh K4 result
    await conn.query(
      `UPDATE sessions s
       SET validated_excel_path = NULL
       FROM groups_table g
       WHERE g.code = s.group_code
         AND g.org_id = $1
         AND s.session_date = $2::date
         AND UPPER(s.slot) = $3`,
      [orgId, resultDate, cleanSlot]
    );
    await freezeMissingTx(conn, orgId, { date: resultDate, slot: cleanSlot });
    await conn.query("COMMIT");
    return rows[0];
  } catch (err) {
    await conn.query("ROLLBACK");
    throw err;
  } finally {
    conn.release();
  }
}

async function deleteSlotResult(orgId, resultDate, slot) {
  const cleanSlot = String(slot || "").trim().toUpperCase();
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    await lockBillingTx(conn, orgId);
    await freezeMissingTx(conn, orgId, { date: resultDate, slot: cleanSlot });
    await conn.query(
      "DELETE FROM slot_results WHERE org_id = $1 AND result_date = $2::date AND slot = $3",
      [orgId, resultDate, cleanSlot]
    );
    await conn.query(
      `UPDATE sessions s
       SET validated_excel_path = NULL
       FROM groups_table g
       WHERE g.code = s.group_code
         AND g.org_id = $1
         AND s.session_date = $2::date
         AND UPPER(s.slot) = $3`,
      [orgId, resultDate, cleanSlot]
    );
    await conn.query("COMMIT");
  } catch (err) {
    await conn.query("ROLLBACK");
    throw err;
  } finally {
    conn.release();
  }
}

async function getSlotResult(orgId, resultDate, slot) {
  const cleanSlot = String(slot || "").trim().toUpperCase();
  const { rows } = await pool.query(
    `SELECT id, org_id, result_date::text AS result_date, slot, result_4d, updated_by, updated_at
     FROM slot_results
     WHERE org_id = $1 AND result_date = $2::date AND slot = $3
     LIMIT 1`,
    [orgId, resultDate, cleanSlot]
  );
  return rows[0] || null;
}

async function getSlotResultsForDate(orgId, resultDate) {
  const { rows } = await pool.query(
    `SELECT id, org_id, result_date::text AS result_date, slot, result_4d, updated_by, updated_at
     FROM slot_results
     WHERE org_id = $1 AND result_date = $2::date
     ORDER BY slot ASC`,
    [orgId, resultDate]
  );
  return rows;
}

function groupRateView(set, groupCode) {
  const g = set.groups.get(groupCode);
  const overrides = g ? g.overrides : { rates: {}, prizes: {} };
  return {
    groupCode,
    defaults: set.defaults,
    overrides,
    effective: g ? g.effective : set.defaults,
    overrideCount: rateCfg.countOverrides(overrides),
    updatedBy: g?.row.updated_by || null,
    updatedAt: g?.row.updated_at || null,
  };
}

async function getGroupRateView(orgId, groupCode) {
  return groupRateView(await loadRateSet(pool, orgId), groupCode);
}

async function getEffectiveRateConfig(orgId, groupCode = null) {
  const set = await loadRateSet(pool, orgId);
  const g = groupCode ? set.groups.get(groupCode) : null;
  if (g) return { ...g.effective, source: "group" };
  return { ...set.defaults, source: set.defRow ? "org" : "default" };
}

/** Rates a bill must use: its frozen snapshot when generated, otherwise the current ones. */
async function getSessionRateConfig(session) {
  const [current, snap] = await Promise.all([
    getEffectiveRateConfig(session.org_id, session.group_code),
    pool.query("SELECT rates, prizes FROM session_rate_snapshots WHERE session_id = $1", [session.id]),
  ]);
  const frozen = snap.rows[0] ? rateCfg.fullConfig(snap.rows[0]) : null;
  const now = { rates: current.rates, prizes: current.prizes };
  return { config: frozen || now, current: now, frozen: Boolean(frozen), outdated: Boolean(frozen) && !rateCfg.sameConfig(frozen, now) };
}

async function getRateSnapshotsBySessionIds(ids) {
  const map = new Map();
  if (!ids.length) return map;
  const { rows } = await pool.query(
    "SELECT session_id, rates, prizes FROM session_rate_snapshots WHERE session_id = ANY($1::int[])", [ids]);
  for (const r of rows) map.set(Number(r.session_id), rateCfg.fullConfig(r));
  return map;
}

/** Rows carry the full effective config; group rows also carry their overrides. */
async function listRateConfigs(orgId) {
  const set = await loadRateSet(pool, orgId);
  const out = set.defRow ? [{ ...set.defRow, ...set.defaults }] : [];
  for (const g of set.groups.values()) {
    out.push({ ...g.row, ...g.effective, overrides: g.overrides, overrideCount: rateCfg.countOverrides(g.overrides) });
  }
  return out;
}

async function clearUnfrozenExcelCacheTx(conn, orgId, groupCode = null) {
  await conn.query(
    `UPDATE sessions s SET validated_excel_path = NULL
     FROM groups_table g
     WHERE g.code = s.group_code AND g.org_id = $1 AND s.validated_excel_path IS NOT NULL
       AND ($2::text IS NULL OR s.group_code = $2)
       AND NOT EXISTS (SELECT 1 FROM session_rate_snapshots x WHERE x.session_id = s.id)`,
    [orgId, groupCode]);
}

async function writeGroupOverridesTx(conn, orgId, groupCode, overrides, updatedBy) {
  if (!rateCfg.countOverrides(overrides)) {
    await conn.query("DELETE FROM rate_configs WHERE org_id = $1 AND group_code = $2", [orgId, groupCode]);
    await clearUnfrozenExcelCacheTx(conn, orgId, groupCode);
    return null;
  }
  const { rows } = await conn.query(
    `INSERT INTO rate_configs (org_id, group_code, rates, prizes, updated_by, updated_at, is_partial)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, NOW(), TRUE)
     ON CONFLICT (org_id, group_code) WHERE group_code IS NOT NULL
     DO UPDATE SET rates = EXCLUDED.rates, prizes = EXCLUDED.prizes, is_partial = TRUE,
                   updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING *`,
    [orgId, groupCode, JSON.stringify(overrides.rates), JSON.stringify(overrides.prizes), updatedBy]);
  await clearUnfrozenExcelCacheTx(conn, orgId, groupCode);
  return rows[0];
}

/** Atomically applies a patch to the default (groupCode null) or one group's overrides. */
async function patchRateConfig(orgId, groupCode, patch, updatedBy = null) {
  return withBillingLock(orgId, async (conn) => {
    await freezeMissingTx(conn, orgId);
    const set = await loadRateSet(conn, orgId);
    if (groupCode) {
      const { rows } = await conn.query("SELECT 1 FROM groups_table WHERE code = $1 AND org_id = $2", [groupCode, orgId]);
      if (!rows.length) throw httpError(404, "Group not found in your organization");
      const r = rateCfg.applyPatch(set.groups.get(groupCode)?.overrides || {}, patch, { allowClear: true });
      if (r.error) throw httpError(400, r.error);
      const effective = rateCfg.applyOverrides(set.defaults, r.config);
      // Ranges saved before overlap checks existed must not block unrelated edits.
      const bad = rateCfg.touchesRanges(patch) && rateCfg.validateRanges(effective);
      if (bad) throw httpError(400, bad);
      const row = await writeGroupOverridesTx(conn, orgId, groupCode, r.config, updatedBy);
      return { row: { ...(row || { org_id: orgId, group_code: groupCode }), ...effective }, view: groupRateView(await loadRateSet(conn, orgId), groupCode) };
    }
    const r = rateCfg.applyPatch(set.defaults, patch);
    if (r.error) throw httpError(400, r.error);
    const checkRanges = rateCfg.touchesRanges(patch);
    const bad = checkRanges && rateCfg.validateRanges(r.config);
    if (bad) throw httpError(400, bad);
    for (const [code, g] of checkRanges ? set.groups : []) {
      const conflict = rateCfg.validateRanges(rateCfg.applyOverrides(r.config, g.overrides));
      if (conflict && !rateCfg.validateRanges(g.effective)) {
        throw httpError(400, `This change conflicts with the custom ranges of group ${code}: ${conflict}. Adjust that group first.`);
      }
    }
    const { rows } = await conn.query(
      `INSERT INTO rate_configs (org_id, group_code, rates, prizes, updated_by, updated_at)
       VALUES ($1, NULL, $2::jsonb, $3::jsonb, $4, NOW())
       ON CONFLICT (org_id) WHERE group_code IS NULL
       DO UPDATE SET rates = EXCLUDED.rates, prizes = EXCLUDED.prizes,
                     updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING *`,
      [orgId, JSON.stringify(r.config.rates), JSON.stringify(r.config.prizes), updatedBy]);
    await clearUnfrozenExcelCacheTx(conn, orgId);
    return { row: rows[0] };
  });
}

/** Replaces a config wholesale; for a group only the differences from the default are stored. */
async function upsertRateConfig(orgId, groupCode, cfg, updatedBy = null) {
  const full = rateCfg.fullConfig(cfg);
  const cleanGroup = groupCode ? String(groupCode).trim() : null;
  if (!cleanGroup) return (await patchRateConfig(orgId, null, full, updatedBy)).row;
  return withBillingLock(orgId, async (conn) => {
    await freezeMissingTx(conn, orgId);
    const set = await loadRateSet(conn, orgId);
    return writeGroupOverridesTx(conn, orgId, cleanGroup, rateCfg.diffConfig(set.defaults, full), updatedBy);
  });
}

async function deleteGroupRateConfig(orgId, groupCode) {
  const cleanGroup = String(groupCode || "").trim();
  return withBillingLock(orgId, async (conn) => {
    await freezeMissingTx(conn, orgId);
    await writeGroupOverridesTx(conn, orgId, cleanGroup, {}, null);
    return groupRateView(await loadRateSet(conn, orgId), cleanGroup);
  });
}

async function getOrgSessionsInRange(orgId, { fromDate, toDate, groupCode = null, slot = null } = {}) {
  const params = [orgId, fromDate, toDate];
  let extra = "";
  if (groupCode) {
    params.push(groupCode);
    extra += ` AND s.group_code = $${params.length}`;
  }
  if (slot) {
    params.push(String(slot).trim().toUpperCase());
    extra += ` AND UPPER(s.slot) = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT s.*, s.session_date::text AS date_str, g.org_id AS org_id, sr.result_4d AS slot_result
     FROM sessions s
     INNER JOIN groups_table g ON g.code = s.group_code
     LEFT JOIN slot_results sr
       ON sr.org_id = g.org_id
      AND sr.result_date = s.session_date
      AND UPPER(sr.slot) = UPPER(s.slot)
     WHERE g.org_id = $1
       AND s.session_date >= $2::date
       AND s.session_date <= $3::date${extra}
     ORDER BY s.session_date DESC, s.slot ASC, s.group_code ASC`,
    params
  );
  return rows;
}

async function getApprovedRowsBySessionIds(sessionIds = []) {
  const ids = sessionIds.map(Number).filter(Number.isFinite);
  const map = new Map();
  if (!ids.length) return map;
  const { rows } = await pool.query(
    `SELECT session_id, si_no, approved_rows
     FROM session_si_items
     WHERE session_id = ANY($1::int[]) AND is_approved = TRUE
     ORDER BY session_id ASC, si_no ASC`,
    [ids]
  );
  for (const r of rows) {
    const sid = Number(r.session_id);
    if (!map.has(sid)) map.set(sid, []);
    const arr = Array.isArray(r.approved_rows) ? r.approved_rows : JSON.parse(r.approved_rows || "[]");
    for (const bet of arr) {
      map.get(sid).push(bet);
    }
  }
  return map;
}

async function getEditedSiItemsInRange(orgId, { fromDate, toDate, groupCode = null, slot = null } = {}) {
  const params = [orgId, fromDate, toDate];
  let extra = "";
  if (groupCode) {
    params.push(groupCode);
    extra += ` AND s.group_code = $${params.length}`;
  }
  if (slot) {
    params.push(String(slot).trim().toUpperCase());
    extra += ` AND UPPER(s.slot) = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT si.session_id, s.group_code, s.session_date::text AS session_date, s.slot,
            si.si_no, si.input_text, si.raw_rows, si.approved_rows, si.approved_by, si.approved_at
     FROM session_si_items si
     INNER JOIN sessions s ON s.id = si.session_id
     INNER JOIN groups_table g ON g.code = s.group_code
     WHERE g.org_id = $1
       AND s.session_date >= $2::date
       AND s.session_date <= $3::date
       AND si.is_approved = TRUE
       AND si.was_edited = TRUE${extra}
     ORDER BY s.session_date ASC, s.id ASC, si.si_no ASC`,
    params
  );
  return rows.map(mapSiItem);
}

module.exports = {
  pool,
  init,
  initTables,
  getParseflowIntegration,
  setParseflowApiKey,
  clearParseflowApiKey,
  getCreditAlertLimits,
  setCreditAlertLimits,
  getCreditCharge,
  reserveCreditCharge,
  completeCreditCharge,
  releaseCreditCharge,
  setCreditTestEnforcement,
  getCreditTestEnforcement,
  getGroups,
  getGroupsForAgent,
  getGroupsForManager,
  getGroupsForWhatsappPhone,
  getGroup,
  addGroup,
  updateGroup,
  deleteGroup,
  setGroupAgents,
  changeGroupMembers,
  changeMemberGroups,
  setGroupManagers,
  createSession,
  getActiveSession,
  getAnyActiveSessionForOwner,
  setWhatsappPick,
  getWhatsappPick,
  clearWhatsappPick,
  getSessionByKey,
  getSessionById,
  setSessionBillImagePath,
  clearSessionBillImage,
  addMessage,
  endSession,
  markSessionEnding,
  completeExport,
  failExport,
  sessionsPendingExport,
  setSessionAiState,
  sessionsPendingAiProcess,
  getGroupOrgId,
  inboxInsert,
  inboxMarkProcessed,
  inboxPending,
  inboxPrune,
  getSessions,
  getMessages,
  getTodaySessionForGroup,
  getDashboardStats,
  getDashboardStatsForAgent,
  getDashboardStatsForManager,
  getSessionsForAgent,
  getSessionsForManager,
  agentCanAccessGroup,
  managerCanAccessGroup,
  managersCanEditGroups,
  getDashboardSeries,
  getTodayStatusMix,
  getMessagesByGroup,
  getSessionsByGroup,
  getSessionsByDate,
  getSessionsForGroupAndDate,
  getGroupStats,
  listAgents,
  createAgent,
  getAgentById,
  getAgentByUsername,
  getAgentByPhoneDigits,
  getAgentBySessionToken,
  getAgentWithHash,
  setAgentSessionToken,
  clearAgentSessionToken,
  updateAgentPassword,
  deleteAgent,
  listManagers,
  createManager,
  getManagerById,
  getManagerByUsername,
  getManagerByPhoneDigits,
  getManagerBySessionToken,
  getManagerWithHash,
  setManagerSessionToken,
  clearManagerSessionToken,
  updateManagerPassword,
  deleteManager,
  getSetting,
  setSetting,
  resetDatabase,
  DEFAULT_ORG_ID,
  groupInOrg,
  filterIdsInOrg,
  setManagersCanEditGroups,
  getRolePermissions,
  updateRolePermissions,
  getOrgSessionFiles,
  resetOrgData,
  getOrganization,
  listOrganizationsWithUsage,
  createOrganization,
  updateOrganization,
  deleteOrganization,
  getOrgUsage,
  getGroupOrgId,
  getTenantAdminByLogin,
  getTenantAdminByUsername,
  getTenantAdminByPhoneDigits,
  getTenantAdminBySessionToken,
  getPrimaryTenantAdmin,
  createTenantAdmin,
  updateTenantAdmin,
  getSuperAdminByUsername,
  getSuperAdminWithHash,
  updateSuperAdminCredentials,
  getSuperAdminBySessionToken,
  setSuperAdminSessionToken,
  createImpersonationToken,
  getImpersonation,
  deleteImpersonationToken,
  listPlans,
  getPlan,
  createPlan,
  updatePlan,
  deletePlan,
  getPlatformOverview,
  getSessionSiItems,
  getSessionSiItem,
  replaceSessionSiItems,
  approveSessionSiItem,
  setSessionValidatedExcelPath,
  upsertSlotResult,
  deleteSlotResult,
  getSlotResult,
  getSlotResultsForDate,
  getEffectiveRateConfig,
  getGroupRateView,
  getSessionRateConfig,
  getRateSnapshotsBySessionIds,
  patchRateConfig,
  listCustomRoles,
  getCustomRole,
  createCustomRole,
  updateCustomRole,
  deleteCustomRole,
  setManagerRole,
  listRateConfigs,
  upsertRateConfig,
  deleteGroupRateConfig,
  getOrgSessionsInRange,
  getApprovedRowsBySessionIds,
  getEditedSiItemsInRange,
};

