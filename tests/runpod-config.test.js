const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  parseEnvAssignments,
  resolveRunpodConfig,
  DEFAULT_RUNPOD_API_URL,
} = require("../runpod-config");

describe("runpod config", () => {
  it("parses KEY=value, spaced assignments, and quoted secrets", () => {
    const parsed = parseEnvAssignments(`
# comment
RUNPOD_API_URL=https://example.proxy.runpod.net
secret = "abc123"
BILLMASTER_PROCESS_KEY='xyz'
`);
    assert.equal(parsed.RUNPOD_API_URL, "https://example.proxy.runpod.net");
    assert.equal(parsed.secret, "abc123");
    assert.equal(parsed.BILLMASTER_PROCESS_KEY, "xyz");
  });

  it("loads the process key from .env.runpod secret when env vars are empty", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runpod-cfg-"));
    const file = path.join(dir, ".env.runpod");
    fs.writeFileSync(file, 'secret = "file-secret-value"\n');
    const cfg = resolveRunpodConfig({
      env: { WHATSAPP_STUB: "0" },
      envFilePath: file,
    });
    assert.equal(cfg.apiKey, "file-secret-value");
    assert.equal(cfg.apiUrl, DEFAULT_RUNPOD_API_URL);
    assert.equal(cfg.enabled, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("prefers explicit env vars over the local file", () => {
    const cfg = resolveRunpodConfig({
      env: {
        RUNPOD_PROCESS_KEY: "env-key",
        RUNPOD_API_URL: "http://127.0.0.1:3999",
        WHATSAPP_STUB: "0",
      },
      fileVars: { secret: "file-secret" },
    });
    assert.equal(cfg.apiKey, "env-key");
    assert.equal(cfg.apiUrl, "http://127.0.0.1:3999");
    assert.equal(cfg.enabled, true);
  });

  it("disables auto-process under WhatsApp stub unless explicitly enabled", () => {
    const off = resolveRunpodConfig({
      env: { WHATSAPP_STUB: "1", RUNPOD_PROCESS_KEY: "k", RUNPOD_API_URL: "http://127.0.0.1:1" },
    });
    assert.equal(off.enabled, false);

    const on = resolveRunpodConfig({
      env: {
        WHATSAPP_STUB: "1",
        RUNPOD_AUTO_PROCESS: "1",
        RUNPOD_PROCESS_KEY: "k",
        RUNPOD_API_URL: "http://127.0.0.1:1",
      },
    });
    assert.equal(on.enabled, true);
  });

  it("stays disabled when RUNPOD_AUTO_PROCESS=0 even with a key", () => {
    const cfg = resolveRunpodConfig({
      env: {
        WHATSAPP_STUB: "0",
        RUNPOD_AUTO_PROCESS: "0",
        RUNPOD_PROCESS_KEY: "k",
        RUNPOD_API_URL: "http://127.0.0.1:1",
      },
    });
    assert.equal(cfg.enabled, false);
  });

  it("never returns the raw file text in the public config snapshot", () => {
    const cfg = resolveRunpodConfig({
      env: { WHATSAPP_STUB: "0", RUNPOD_PROCESS_KEY: "super-secret-key" },
    });
    const snapshot = JSON.stringify(cfg.publicStatus());
    assert.equal(snapshot.includes("super-secret-key"), false);
    assert.equal(cfg.publicStatus().enabled, true);
    assert.equal(cfg.publicStatus().configured, true);
  });
});
