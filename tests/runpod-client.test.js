const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createRunpodClient } = require("../runpod-client");
const { startRunpodStub } = require("./helpers/runpod-stub");

describe("runpod client", () => {
  let stub;
  let tmpDir;
  let inputPath;

  before(async () => {
    stub = await startRunpodStub();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "runpod-client-"));
    inputPath = path.join(tmpDir, "bot.xlsm");
    fs.writeFileSync(inputPath, Buffer.from("PK-bot-excel"));
  });

  after(async () => {
    await stub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function client(overrides = {}) {
    return createRunpodClient({
      baseUrl: stub.url,
      apiKey: stub.state.apiKey,
      pollIntervalMs: 20,
      pollTimeoutMs: 2000,
      requestTimeoutMs: 2000,
      ...overrides,
    });
  }

  it("reports health without sending the process key", async () => {
    const health = await client().health();
    assert.equal(health.ok, true);
    assert.equal(health.model_loaded, true);
  });

  it("submits a workbook, polls until done, and downloads the BILL file", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 40;
    stub.state.resultBuffer = Buffer.from("PK-processed-bill");
    const dest = path.join(tmpDir, "out.xlsm");
    const result = await client().processFile(inputPath, dest);
    assert.equal(result.status, "done");
    assert.ok(result.jobId);
    assert.equal(fs.readFileSync(dest).toString(), "PK-processed-bill");
    assert.ok(stub.state.processCalls >= 1);
  });

  it("rejects processing calls with a wrong API key", async () => {
    await assert.rejects(
      () => client({ apiKey: "wrong-key" }).processFile(inputPath, path.join(tmpDir, "bad.xlsm")),
      /401|Unauthorized/i
    );
  });

  it("surfaces a failed GPU job without writing a result file", async () => {
    stub.state.mode = "fail";
    stub.state.delayMs = 10;
    const dest = path.join(tmpDir, "failed.xlsm");
    await assert.rejects(() => client().processFile(inputPath, dest), /Simulated GPU failure/);
    assert.equal(fs.existsSync(dest), false);
  });

  it("times out when a job stays running past the poll limit", async () => {
    stub.state.mode = "hang";
    stub.state.delayMs = 0;
    await assert.rejects(
      () => client({ pollTimeoutMs: 120, pollIntervalMs: 20 }).processFile(inputPath, path.join(tmpDir, "hang.xlsm")),
      /timed out|timeout/i
    );
  });

  it("resumes an existing job id instead of submitting the workbook again", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.resultBuffer = Buffer.from("PK-resumed-bill");
    const before = stub.state.processCalls;
    const submitted = await client().submit(inputPath);
    const dest = path.join(tmpDir, "resume.xlsm");
    const result = await client().resumeJob(submitted.job_id, dest);
    assert.equal(result.status, "done");
    assert.equal(fs.readFileSync(dest).toString(), "PK-resumed-bill");
    assert.equal(stub.state.processCalls, before + 1);
  });

  it("retries a temporary poll failure and still downloads the result", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 20;
    stub.state.pollFailures = 2;
    stub.state.resultBuffer = Buffer.from("PK-after-poll-retry");
    const dest = path.join(tmpDir, "poll-retry.xlsm");
    const result = await client().processFile(inputPath, dest);
    assert.equal(result.status, "done");
    assert.equal(fs.readFileSync(dest).toString(), "PK-after-poll-retry");
  });

  it("rejects an empty GPU result file", async () => {
    stub.state.mode = "ok";
    stub.state.delayMs = 10;
    stub.state.resultBuffer = Buffer.alloc(0);
    const dest = path.join(tmpDir, "empty.xlsm");
    await assert.rejects(() => client().processFile(inputPath, dest), /empty result/i);
    assert.equal(fs.existsSync(dest), false);
    stub.state.resultBuffer = Buffer.from("PK-processed-bill");
  });

  it("fails fast when the GPU API is down", async () => {
    stub.state.mode = "down";
    await assert.rejects(
      () => client().processFile(inputPath, path.join(tmpDir, "down.xlsm")),
      /503|unavailable|down/i
    );
    stub.state.mode = "ok";
  });
});
