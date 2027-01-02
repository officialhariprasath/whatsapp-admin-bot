const fs = require("fs");
const path = require("path");

const DEFAULT_RUNPOD_API_URL = "https://vpz0036k3triro-8000.proxy.runpod.net";
const DEFAULT_ENV_FILE = path.join(__dirname, ".env.runpod");
const DEFAULT_RUNPOD_CONTROL_URL = "https://api.runpod.io/v2";
const DEFAULT_RUNPOD_VOLUME_ID = "hg4o1nzaxh";
const DEFAULT_RUNPOD_DATA_CENTER = "CA-MTL-1";
const DEFAULT_RUNPOD_IMAGE = "runpod/pytorch:3.1.1-cu1320-torch280-ubuntu2404";
const DEFAULT_RUNPOD_GPUS = ["NVIDIA A40", "NVIDIA RTX A6000"];

function stripQuotes(value) {
  const text = String(value ?? "").trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

function parseEnvAssignments(text) {
  const out = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    out[key] = stripQuotes(line.slice(eq + 1));
  }
  return out;
}

function readEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  try {
    return parseEnvAssignments(fs.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

function firstValue(...values) {
  for (const value of values) {
    const text = String(value ?? "").trim();
    if (text) return text;
  }
  return "";
}

function envFlag(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return null;
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  return null;
}

function podIdFromUrl(url) {
  const text = String(url || "").trim();
  const proxy = text.match(/https?:\/\/([a-z0-9]+)-\d+\.proxy\.runpod\.net/i);
  if (proxy) return proxy[1];
  const local = text.match(/\/([a-z0-9]{8,})\/?$/i);
  return local ? local[1] : "";
}

function proxyUrlForPod(podId) {
  const id = String(podId || "").trim();
  return id ? `https://${id}-8000.proxy.runpod.net` : "";
}

function replacePodInUrl(url, oldId, newId) {
  const current = String(url || "");
  if (oldId && current.includes(oldId)) return current.split(oldId).join(newId);
  if (/proxy\.runpod\.net/i.test(current) || !current) return proxyUrlForPod(newId);
  return current.replace(/\/+$/, "") + "/" + newId;
}

function resolveRunpodConfig({ env = process.env, envFilePath = DEFAULT_ENV_FILE, fileVars } = {}) {
  const file = fileVars || readEnvFile(envFilePath);
  const apiKey = firstValue(
    env.RUNPOD_PROCESS_KEY,
    env.BILLMASTER_PROCESS_KEY,
    env.RUNPOD_API_KEY,
    file.RUNPOD_PROCESS_KEY,
    file.BILLMASTER_PROCESS_KEY,
    file.RUNPOD_API_KEY,
    file.secret,
    file.SECRET
  );
  const apiUrl = firstValue(env.RUNPOD_API_URL, file.RUNPOD_API_URL, apiKey ? DEFAULT_RUNPOD_API_URL : "").replace(/\/+$/, "");
  const accountKey = firstValue(
    env.RUNPOD_ACCOUNT_KEY,
    file.RUNPOD_ACCOUNT_KEY,
    file.API_KEY,
    file.api_key
  );
  const podId = firstValue(env.RUNPOD_POD_ID, file.RUNPOD_POD_ID, podIdFromUrl(apiUrl));
  const manageFlag = envFlag(env.RUNPOD_MANAGE_GPU);
  const manageGpu = manageFlag === false ? false : Boolean(accountKey && podId);
  const idleStop = envFlag(env.RUNPOD_IDLE_STOP) === true;
  const autoFlag = envFlag(env.RUNPOD_AUTO_PROCESS);
  const stub = String(env.WHATSAPP_STUB || "") === "1";
  let enabled = Boolean(apiUrl && apiKey);
  if (autoFlag === false) enabled = false;
  else if (stub && autoFlag !== true) enabled = false;
  else if (autoFlag === true) enabled = Boolean(apiUrl && apiKey);

  const pollIntervalMs = Math.max(20, Number(env.RUNPOD_POLL_INTERVAL_MS) || 2000);
  const pollTimeoutMs = Math.max(100, Number(env.RUNPOD_POLL_TIMEOUT_MS) || 10 * 60 * 1000);
  const requestTimeoutMs = Math.max(1000, Number(env.RUNPOD_REQUEST_TIMEOUT_MS) || 30000);
  const readyTimeoutMs = Math.max(100, Number(env.RUNPOD_READY_TIMEOUT_MS) || 10 * 60 * 1000);
  const readyPollMs = Math.max(20, Number(env.RUNPOD_READY_POLL_MS) || 4000);
  const idleMs = Math.max(1000, Number(env.RUNPOD_IDLE_MS) || 15 * 60 * 1000);
  const gpuIds = String(env.RUNPOD_GPU_IDS || DEFAULT_RUNPOD_GPUS.join(","))
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  return {
    enabled,
    apiUrl,
    apiKey,
    accountKey,
    podId,
    manageGpu,
    idleStop,
    idleMs,
    pollIntervalMs,
    pollTimeoutMs,
    requestTimeoutMs,
    readyTimeoutMs,
    readyPollMs,
    controlUrl: firstValue(env.RUNPOD_CONTROL_URL, file.RUNPOD_CONTROL_URL, DEFAULT_RUNPOD_CONTROL_URL).replace(/\/+$/, ""),
    volumeId: firstValue(env.RUNPOD_VOLUME_ID, file.RUNPOD_VOLUME_ID, DEFAULT_RUNPOD_VOLUME_ID),
    dataCenterId: firstValue(env.RUNPOD_DATA_CENTER, file.RUNPOD_DATA_CENTER, DEFAULT_RUNPOD_DATA_CENTER),
    image: firstValue(env.RUNPOD_IMAGE, file.RUNPOD_IMAGE, DEFAULT_RUNPOD_IMAGE),
    gpuIds,
    publicStatus() {
      return {
        enabled,
        configured: Boolean(apiUrl && apiKey),
        apiUrl: apiUrl || null,
        manageGpu,
        podId: podId || null,
      };
    },
  };
}

module.exports = {
  DEFAULT_RUNPOD_API_URL,
  parseEnvAssignments,
  resolveRunpodConfig,
  podIdFromUrl,
  proxyUrlForPod,
  replacePodInUrl,
};
