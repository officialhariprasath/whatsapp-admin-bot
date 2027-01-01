const fs = require("fs");
const path = require("path");
const axios = require("axios");
const FormData = require("form-data");

function trimSlash(url) {
  return String(url || "").replace(/\/+$/, "");
}

function errorFromAxios(err, fallback) {
  const status = err?.response?.status;
  const detail = err?.response?.data?.detail || err?.response?.data?.error || err?.message || fallback;
  const wrapped = new Error(status ? `${status} ${detail}` : String(detail));
  wrapped.status = status || 0;
  return wrapped;
}

function createRunpodClient({
  baseUrl,
  apiKey,
  pollIntervalMs = 2000,
  pollTimeoutMs = 10 * 60 * 1000,
  requestTimeoutMs = 30000,
  http = axios,
} = {}) {
  const root = trimSlash(baseUrl);
  const headers = { "x-api-key": apiKey };

  async function health() {
    try {
      const res = await http.get(`${root}/health`, { timeout: requestTimeoutMs });
      return res.data || {};
    } catch (err) {
      throw errorFromAxios(err, "RunPod health check failed");
    }
  }

  async function submit(filePath) {
    const form = new FormData();
    form.append("file", fs.createReadStream(filePath), {
      filename: path.basename(filePath),
      contentType: "application/vnd.ms-excel.sheet.macroEnabled.12",
    });
    try {
      const res = await http.post(`${root}/v1/process`, form, {
        timeout: requestTimeoutMs,
        headers: { ...headers, ...form.getHeaders() },
        maxBodyLength: 30 * 1024 * 1024,
        maxContentLength: 30 * 1024 * 1024,
      });
      if (!res.data?.job_id) throw new Error("RunPod did not return a job id");
      return res.data;
    } catch (err) {
      if (err.message === "RunPod did not return a job id") throw err;
      throw errorFromAxios(err, "RunPod submit failed");
    }
  }

  async function getJob(jobId) {
    try {
      const res = await http.get(`${root}/v1/jobs/${encodeURIComponent(jobId)}`, {
        timeout: requestTimeoutMs,
        headers,
      });
      return res.data || {};
    } catch (err) {
      throw errorFromAxios(err, "RunPod job status failed");
    }
  }

  async function downloadResult(jobId) {
    try {
      const res = await http.get(`${root}/v1/jobs/${encodeURIComponent(jobId)}/result`, {
        timeout: requestTimeoutMs,
        headers,
        responseType: "arraybuffer",
      });
      return Buffer.from(res.data);
    } catch (err) {
      throw errorFromAxios(err, "RunPod result download failed");
    }
  }

  async function processFile(filePath, destPath, { onJobId } = {}) {
    if (!filePath || !fs.existsSync(filePath)) throw new Error("Bot Excel file is missing");
    const submitted = await submit(filePath);
    const jobId = submitted.job_id;
    if (typeof onJobId === "function") await onJobId(jobId);

    return resumeJob(jobId, destPath);
  }

  async function resumeJob(jobId, destPath) {
    if (!jobId) throw new Error("RunPod job id is missing");
    const started = Date.now();
    let job = { status: "queued" };
    let pollErrors = 0;
    while (Date.now() - started <= pollTimeoutMs) {
      try {
        job = await getJob(jobId);
        pollErrors = 0;
      } catch (err) {
        pollErrors += 1;
        if (pollErrors >= 5) throw err;
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        continue;
      }
      if (job.status === "done") {
        const buffer = await downloadResult(jobId);
        if (!buffer.length) throw new Error("RunPod returned an empty result file");
        fs.writeFileSync(destPath, buffer);
        return { status: "done", jobId, rows: job.rows, tickets: job.tickets, na: job.na };
      }
      if (job.status === "failed") {
        throw new Error(job.error || "RunPod job failed");
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    throw new Error(`RunPod job ${jobId} timed out`);
  }

  return { health, submit, getJob, downloadResult, processFile, resumeJob };
}

module.exports = { createRunpodClient };
