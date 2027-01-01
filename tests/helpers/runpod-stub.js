const http = require("node:http");
const crypto = require("node:crypto");

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve(port);
    });
  });
}

async function startRunpodStub({ apiKey = "test-runpod-key" } = {}) {
  const jobs = new Map();
  const state = {
    apiKey,
    mode: "ok",
    delayMs: 0,
    failError: "Simulated GPU failure",
    resultBuffer: Buffer.from("PK-fake-xlsm"),
    unauthorized: 0,
    processCalls: 0,
    healthOk: true,
    modelLoaded: true,
    pollFailures: 0,
    inFlight: 0,
    maxInFlight: 0,
  };

  const server = http.createServer(async (req, res) => {
    const send = (status, body, headers = {}) => {
      res.statusCode = status;
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      if (Buffer.isBuffer(body)) {
        res.end(body);
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && req.url === "/health") {
      return send(200, { ok: state.healthOk, model_loaded: state.modelLoaded, error: state.healthOk ? null : "down" });
    }

    const key = req.headers["x-api-key"];
    if (key !== state.apiKey) {
      state.unauthorized += 1;
      return send(401, { detail: "Unauthorized" });
    }

    if (req.method === "POST" && req.url === "/v1/process") {
      if (state.mode === "down") {
        req.resume();
        return send(503, { detail: "GPU unavailable" });
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      if (!raw.length) return send(400, { detail: "Empty file" });
      state.processCalls += 1;
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      const jobId = crypto.randomBytes(8).toString("hex");
      const job = { id: jobId, status: "queued", error: null, rows: null, tickets: null, na: null };
      jobs.set(jobId, job);
      setTimeout(() => {
        if (state.mode === "fail") {
          job.status = "failed";
          job.error = state.failError;
          state.inFlight = Math.max(0, state.inFlight - 1);
          return;
        }
        if (state.mode === "hang") {
          job.status = "running";
          return;
        }
        job.status = "done";
        job.rows = 2;
        job.tickets = 1;
        job.na = 0;
        state.inFlight = Math.max(0, state.inFlight - 1);
      }, state.delayMs);
      return send(200, { job_id: jobId, status: "queued" });
    }

    const statusMatch = req.url.match(/^\/v1\/jobs\/([^/]+)$/);
    if (req.method === "GET" && statusMatch) {
      if (state.pollFailures > 0) {
        state.pollFailures -= 1;
        return send(503, { detail: "temporary poll failure" });
      }
      const job = jobs.get(statusMatch[1]);
      if (!job) return send(404, { detail: "Job not found" });
      return send(200, {
        job_id: job.id,
        status: job.status,
        rows: job.rows,
        tickets: job.tickets,
        na: job.na,
        error: job.error,
        output_name: "result_BILL.xlsm",
      });
    }

    const resultMatch = req.url.match(/^\/v1\/jobs\/([^/]+)\/result$/);
    if (req.method === "GET" && resultMatch) {
      const job = jobs.get(resultMatch[1]);
      if (!job) return send(404, { detail: "Job not found" });
      if (job.status !== "done") return send(409, { detail: `Job is ${job.status}` });
      return send(200, state.resultBuffer, {
        "Content-Type": "application/vnd.ms-excel.sheet.macroEnabled.12",
        "Content-Disposition": 'attachment; filename="result_BILL.xlsm"',
      });
    }

    send(404, { detail: "Not found" });
  });

  const port = await listen(server);
  return {
    state,
    jobs,
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

module.exports = { startRunpodStub };
