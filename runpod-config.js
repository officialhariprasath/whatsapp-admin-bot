const fs = require("fs");
const path = require("path");

const DEFAULT_RUNPOD_API_URL = "https://nlpi8zj276qc5h-8000.proxy.runpod.net";
const DEFAULT_ENV_FILE = path.join(__dirname, ".env.runpod");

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
  const autoFlag = envFlag(env.RUNPOD_AUTO_PROCESS);
  const stub = String(env.WHATSAPP_STUB || "") === "1";
  let enabled = Boolean(apiUrl && apiKey);
  if (autoFlag === false) enabled = false;
  else if (stub && autoFlag !== true) enabled = false;
  else if (autoFlag === true) enabled = Boolean(apiUrl && apiKey);

  const pollIntervalMs = Math.max(20, Number(env.RUNPOD_POLL_INTERVAL_MS) || 2000);
  const pollTimeoutMs = Math.max(100, Number(env.RUNPOD_POLL_TIMEOUT_MS) || 10 * 60 * 1000);
  const requestTimeoutMs = Math.max(1000, Number(env.RUNPOD_REQUEST_TIMEOUT_MS) || 30000);

  return {
    enabled,
    apiUrl,
    apiKey,
    pollIntervalMs,
    pollTimeoutMs,
    requestTimeoutMs,
    publicStatus() {
      return {
        enabled,
        configured: Boolean(apiUrl && apiKey),
        apiUrl: apiUrl || null,
      };
    },
  };
}

module.exports = {
  DEFAULT_RUNPOD_API_URL,
  parseEnvAssignments,
  resolveRunpodConfig,
};
