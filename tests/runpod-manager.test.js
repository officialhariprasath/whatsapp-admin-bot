const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { resolveRunpodConfig, podIdFromUrl, proxyUrlForPod } = require("../runpod-config");
const { createRunpodManager } = require("../runpod-manager");
const { startRunpodControlStub } = require("./helpers/runpod-control-stub");

describe("runpod manager config", () => {
  it("reads the account key separately from the Excel process key", () => {
    const cfg = resolveRunpodConfig({
      env: {
        WHATSAPP_STUB: "0",
        RUNPOD_PROCESS_KEY: "process-key",
        RUNPOD_API_KEY: "should-stay-process-alias",
        RUNPOD_ACCOUNT_KEY: "account-key",
        RUNPOD_API_URL: "https://podabc123456-8000.proxy.runpod.net",
      },
      fileVars: { API_KEY: "file-account-key", secret: "file-process" },
    });
    assert.equal(cfg.apiKey, "process-key");
    assert.equal(cfg.accountKey, "account-key");
    assert.equal(cfg.podId, "podabc123456");
    assert.equal(cfg.manageGpu, true);
    const snapshot = JSON.stringify(cfg.publicStatus());
    assert.equal(snapshot.includes("account-key"), false);
    assert.equal(snapshot.includes("process-key"), false);
  });

  it("parses the pod id from a proxy URL", () => {
    assert.equal(podIdFromUrl("https://zxhctzno8mjn26-8000.proxy.runpod.net"), "zxhctzno8mjn26");
    assert.equal(proxyUrlForPod("zxhctzno8mjn26"), "https://zxhctzno8mjn26-8000.proxy.runpod.net");
  });

  it("does not manage the GPU when no account key is configured", () => {
    const cfg = resolveRunpodConfig({
      env: {
        WHATSAPP_STUB: "0",
        RUNPOD_AUTO_PROCESS: "1",
        RUNPOD_PROCESS_KEY: "process-key",
        RUNPOD_API_URL: "https://podabc123456-8000.proxy.runpod.net",
      },
      fileVars: {},
    });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.manageGpu, false);
    assert.equal(cfg.accountKey, "");
  });
});

describe("runpod manager lifecycle", () => {
  let stub;
  let memory;

  before(async () => {
    stub = await startRunpodControlStub();
  });

  after(async () => {
    await stub.close();
  });

  beforeEach(() => {
    memory = new Map();
    stub.state.startFails = false;
    stub.state.created = [];
    stub.state.actions = [];
    stub.state.execs = [];
    stub.state.execNotReady = 0;
    stub.state.uvicornRunning = true;
    stub.setPodStatus(stub.podId, "RUNNING");
    stub.health.set(stub.podId, { ok: true, model_loaded: true, error: null, up: true });
  });

  function manager() {
    const cfg = resolveRunpodConfig({
      env: {
        WHATSAPP_STUB: "0",
        RUNPOD_AUTO_PROCESS: "1",
        RUNPOD_PROCESS_KEY: stub.state.processKey,
        RUNPOD_ACCOUNT_KEY: stub.state.accountKey,
        RUNPOD_API_URL: stub.proxyUrl(stub.podId),
        RUNPOD_CONTROL_URL: stub.controlUrl,
        RUNPOD_POD_ID: stub.podId,
        RUNPOD_READY_TIMEOUT_MS: "2000",
        RUNPOD_READY_POLL_MS: "20",
      },
      fileVars: {},
    });
    return createRunpodManager({
      config: cfg,
      store: {
        get: async (key) => (memory.has(key) ? memory.get(key) : null),
        set: async (key, value) => { memory.set(key, value); },
      },
    });
  }

  it("does not start a pod when health is already ready", async () => {
    const ready = await manager().ensureReady();
    assert.equal(ready.apiUrl, stub.proxyUrl(stub.podId));
    assert.equal(ready.action, "already-ready");
    assert.equal(stub.state.actions.length, 0);
    assert.equal(stub.state.created.length, 0);
  });

  it("starts a stopped pod, boots the API, and keeps the same URL", async () => {
    stub.setPodStatus(stub.podId, "EXITED");
    stub.state.uvicornRunning = false;
    stub.health.set(stub.podId, { ok: false, model_loaded: false, error: null, up: false });
    const ready = await manager().ensureReady();
    assert.equal(ready.action, "started");
    assert.equal(ready.podId, stub.podId);
    assert.equal(ready.apiUrl, stub.proxyUrl(stub.podId));
    assert.equal(stub.state.actions.some((row) => row.action === "start"), true);
    assert.equal(stub.state.created.length, 0);
    assert.equal(memory.get("runpod_api_url"), stub.proxyUrl(stub.podId));
  });

  it("creates a replacement pod and stores the new URL when start fails", async () => {
    stub.setPodStatus(stub.podId, "EXITED");
    stub.state.uvicornRunning = false;
    stub.health.set(stub.podId, { ok: false, model_loaded: false, error: null, up: false });
    stub.state.startFails = true;
    const ready = await manager().ensureReady();
    assert.equal(ready.action, "replaced");
    assert.notEqual(ready.podId, stub.podId);
    assert.equal(ready.apiUrl, stub.proxyUrl(ready.podId));
    assert.equal(stub.state.created.length, 1);
    assert.equal(stub.state.created[0].body.mounts.network[0].volumeId, "hg4o1nzaxh");
    assert.equal(stub.state.created[0].body.dataCenterIds[0], "CA-MTL-1");
    assert.equal(memory.get("runpod_pod_id"), ready.podId);
    assert.equal(memory.get("runpod_api_url"), ready.apiUrl);
  });

  it("boots the API even when the process probe command itself contains uvicorn", async () => {
    stub.setPodStatus(stub.podId, "EXITED");
    stub.state.uvicornRunning = false;
    stub.health.set(stub.podId, { ok: false, model_loaded: false, error: null, up: false });
    const ready = await manager().ensureReady();
    assert.equal(ready.action, "started");
    assert.equal(stub.state.uvicornRunning, true);
    assert.equal(stub.state.execs.some((row) => JSON.stringify(row.command).includes("python -m uvicorn")), true);
  });

  it("retries Excel API boot when RunPod exec is not ready yet", async () => {
    stub.setPodStatus(stub.podId, "EXITED");
    stub.state.uvicornRunning = false;
    stub.state.execNotReady = 2;
    stub.health.set(stub.podId, { ok: false, model_loaded: false, error: null, up: false });
    const ready = await manager().ensureReady();
    assert.equal(ready.action, "started");
    assert.equal(stub.state.uvicornRunning, true);
    assert.ok(stub.state.execs.length >= 3);
  });

  it("reuses a stored replacement URL after restart even if env still has the old URL", async () => {
    stub.setPodStatus(stub.podId, "EXITED");
    stub.state.uvicornRunning = false;
    stub.health.set(stub.podId, { ok: false, model_loaded: false, error: null, up: false });
    stub.state.startFails = true;
    const first = await manager().ensureReady();
    stub.health.set(first.podId, { ok: true, model_loaded: true, error: null, up: true });
    stub.state.uvicornRunning = true;
    const second = await manager().ensureReady();
    assert.equal(second.podId, first.podId);
    assert.equal(second.apiUrl, first.apiUrl);
    assert.equal(second.action, "already-ready");
  });

  it("stops the current pod only when idle-stop is enabled", async () => {
    const cfg = resolveRunpodConfig({
      env: {
        WHATSAPP_STUB: "0",
        RUNPOD_PROCESS_KEY: stub.state.processKey,
        RUNPOD_ACCOUNT_KEY: stub.state.accountKey,
        RUNPOD_API_URL: stub.proxyUrl(stub.podId),
        RUNPOD_CONTROL_URL: stub.controlUrl,
        RUNPOD_POD_ID: stub.podId,
        RUNPOD_IDLE_STOP: "1",
      },
      fileVars: {},
    });
    const gpu = createRunpodManager({
      config: cfg,
      store: {
        get: async (key) => (memory.has(key) ? memory.get(key) : null),
        set: async (key, value) => { memory.set(key, value); },
      },
    });
    const stopped = await gpu.stopIfIdle({ idleMs: 1, now: Date.now() + 10 });
    assert.equal(stopped.stopped, true);
    assert.equal(stub.pods.get(stub.podId).status, "EXITED");
  });
});
