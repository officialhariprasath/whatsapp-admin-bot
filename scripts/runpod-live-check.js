/**
 * One-shot live GPU check. Reads the process key from env/.env.runpod and never prints it.
 * Usage: node scripts/runpod-live-check.js <bot-excel-path> [output-path]
 */
const fs = require("fs");
const path = require("path");
const { resolveRunpodConfig } = require("../runpod-config");
const { createRunpodClient } = require("../runpod-client");
const { parseModelWorkbook } = require("../kl-engine");

async function main() {
  const inputPath = process.argv[2];
  const outputPath = process.argv[3] || path.join(require("os").tmpdir(), "runpod-live-check_BILL.xlsm");
  if (!inputPath || !fs.existsSync(inputPath)) {
    console.error("Provide an existing Bot Excel path");
    process.exit(2);
  }

  const cfg = resolveRunpodConfig({
    env: { ...process.env, WHATSAPP_STUB: "0", RUNPOD_AUTO_PROCESS: "1" },
  });
  if (!cfg.apiUrl || !cfg.apiKey) {
    console.error("RunPod URL/key is not configured");
    process.exit(2);
  }

  const client = createRunpodClient({
    baseUrl: cfg.apiUrl,
    apiKey: cfg.apiKey,
    pollIntervalMs: cfg.pollIntervalMs,
    pollTimeoutMs: Math.max(cfg.pollTimeoutMs, 180000),
    requestTimeoutMs: cfg.requestTimeoutMs,
  });

  const health = await client.health();
  console.log(JSON.stringify({ health_ok: Boolean(health.ok), model_loaded: Boolean(health.model_loaded) }));
  if (!health.ok || !health.model_loaded) process.exit(1);

  const started = Date.now();
  const result = await client.processFile(inputPath, outputPath);
  const parsed = parseModelWorkbook(fs.readFileSync(outputPath));
  console.log(JSON.stringify({
    status: result.status,
    jobId: result.jobId,
    rows: result.rows,
    tickets: result.tickets,
    na: result.na,
    siBlocks: parsed.siBlocks.length,
    bytes: fs.statSync(outputPath).size,
    elapsedMs: Date.now() - started,
    outputPath,
  }));
}

main().catch((err) => {
  console.error(err.message || String(err));
  process.exit(1);
});
