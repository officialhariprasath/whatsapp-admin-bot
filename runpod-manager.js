const { replacePodInUrl } = require("./runpod-config");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(body, fallback) {
  if (!body) return fallback;
  if (typeof body === "string") return body;
  return body.error || body.detail || body.message || fallback;
}

function isGpuUnavailable(status, body) {
  const text = String(errorText(body, "")).toLowerCase();
  return status === 400 && /gpu|capacity|enough free/.test(text);
}

async function requestJson(url, { method = "GET", headers = {}, body, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body == null ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await res.text();
    let parsed = null;
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = { error: raw.slice(0, 240) };
      }
    }
    return { status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

function createRunpodManager({
  config,
  store,
  http = requestJson,
  wait = sleep,
  now = () => Date.now(),
} = {}) {
  let lastBusyAt = now();
  let currentPodId = config.podId;
  let currentUrl = config.apiUrl;

  function controlHeaders() {
    return {
      Authorization: `Bearer ${config.accountKey}`,
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0",
    };
  }

  async function loadStored() {
    if (!store) return;
    const storedId = await store.get("runpod_pod_id");
    const storedUrl = await store.get("runpod_api_url");
    if (storedId) currentPodId = storedId;
    if (storedUrl) currentUrl = storedUrl;
  }

  async function persist() {
    if (!store) return;
    await store.set("runpod_pod_id", currentPodId);
    await store.set("runpod_api_url", currentUrl);
  }

  async function health(url = currentUrl) {
    try {
      const res = await http(`${String(url).replace(/\/+$/, "")}/health`, {
        method: "GET",
        headers: { "User-Agent": "Mozilla/5.0" },
        timeoutMs: config.requestTimeoutMs,
      });
      return { status: res.status, ...(res.body || {}) };
    } catch (err) {
      return { status: 0, ok: false, model_loaded: false, error: err.message };
    }
  }

  function isReady(info) {
    return Boolean(info && info.status === 200 && info.ok && info.model_loaded);
  }

  async function control(method, path, body) {
    return http(`${config.controlUrl}${path}`, {
      method,
      headers: controlHeaders(),
      body,
      timeoutMs: Math.max(config.requestTimeoutMs, 30000),
    });
  }

  async function getPod(podId = currentPodId) {
    const res = await control("GET", `/pods/${encodeURIComponent(podId)}`);
    if (res.status !== 200) {
      const err = new Error(errorText(res.body, `RunPod get pod failed (${res.status})`));
      err.status = res.status;
      throw err;
    }
    return res.body;
  }

  async function waitForStatus(podId, wanted, timeoutMs) {
    const started = now();
    while (now() - started <= timeoutMs) {
      const pod = await getPod(podId);
      if (wanted.includes(pod.status)) return pod;
      await wait(config.readyPollMs);
    }
    throw new Error(`RunPod pod ${podId} did not reach ${wanted.join("/")}`);
  }

  function apiProcessRunning(stdout) {
    return String(stdout || "")
      .split(/\r?\n/)
      .some((line) => !/\bpgrep\b/.test(line) && /python(?:\d+(?:\.\d+)*)?\s+-m\s+uvicorn\s+runpod_api:app/.test(line));
  }

  async function execWithRetry(podId, payload) {
    const started = now();
    let last = null;
    while (now() - started <= Math.min(config.readyTimeoutMs, 60000)) {
      last = await control("POST", `/pods/${encodeURIComponent(podId)}/exec`, payload);
      if (last.status === 200) return last;
      if (last.status !== 409 && last.status !== 503) {
        throw new Error(errorText(last.body, `RunPod exec failed (${last.status})`));
      }
      await wait(config.readyPollMs);
    }
    throw new Error(errorText(last?.body, "RunPod exec did not become available"));
  }

  async function bootApi(podId) {
    const probe = await execWithRetry(podId, {
      command: ["sh", "-c", "pgrep -af 'python -m uvicorn runpod_api:app' || true"],
      timeoutSeconds: 15,
      cwd: "/workspace",
    });
    if (apiProcessRunning(probe.body?.stdout)) return;
    const started = await execWithRetry(podId, {
      command: [
        "sh",
        "-c",
        "mkdir -p /workspace/logs; cd /workspace/app; nohup /workspace/venvs/qwen-env/bin/python -m uvicorn runpod_api:app --host 0.0.0.0 --port 8000 >/workspace/logs/uvicorn-recovery.log 2>&1 & echo STARTED",
      ],
      timeoutSeconds: 15,
      cwd: "/workspace/app",
      env: { BILLMASTER_PROCESS_KEY: config.apiKey },
    });
    if (!String(started.body?.stdout || "").includes("STARTED") && started.body?.exitCode !== 0) {
      throw new Error("RunPod Excel API did not start");
    }
  }

  async function waitUntilReady(url) {
    const started = now();
    let last = null;
    while (now() - started <= config.readyTimeoutMs) {
      last = await health(url);
      if (isReady(last)) return last;
      await wait(config.readyPollMs);
    }
    throw new Error(last?.error || "RunPod model did not become ready");
  }

  async function startPod(podId) {
    const res = await control("POST", `/pods/${encodeURIComponent(podId)}/action`, { action: "start" });
    if (res.status === 200) return { ok: true, pod: res.body };
    return { ok: false, status: res.status, body: res.body };
  }

  async function createReplacement() {
    let lastError = "No GPU fallback succeeded";
    for (const gpuId of config.gpuIds) {
      const res = await control("POST", "/pods", {
        name: "billmaster-gpu",
        image: config.image,
        cloud: "SECURE",
        dataCenterIds: [config.dataCenterId],
        gpu: { id: gpuId, count: 1 },
        disk: 50,
        ports: ["8888/http", "8000/http", "22/tcp"],
        mounts: { network: [{ volumeId: config.volumeId, path: "/workspace" }] },
      });
      if (res.status === 200 || res.status === 201) return res.body;
      lastError = errorText(res.body, `create failed (${res.status})`);
    }
    throw new Error(lastError);
  }

  async function ensureReady() {
    lastBusyAt = now();
    if (!config.manageGpu) {
      const info = await health(currentUrl);
      if (!isReady(info) && currentUrl) {
        throw new Error(info.error || "RunPod health check failed");
      }
      return { apiUrl: currentUrl, podId: currentPodId, action: "unmanaged" };
    }

    await loadStored();
    const initial = await health(currentUrl);
    if (isReady(initial)) {
      await persist();
      return { apiUrl: currentUrl, podId: currentPodId, action: "already-ready" };
    }

    let action = "started";
    let pod;
    try {
      pod = await getPod(currentPodId);
    } catch (err) {
      if (err.status !== 404) throw err;
      pod = { status: "MISSING" };
    }

    if (pod.status === "EXITED" || pod.status === "ERROR") {
      const started = await startPod(currentPodId);
      if (!started.ok) {
        if (!isGpuUnavailable(started.status, started.body)) {
          throw new Error(errorText(started.body, "RunPod start failed"));
        }
        const created = await createReplacement();
        const oldId = currentPodId;
        currentPodId = created.id;
        currentUrl = replacePodInUrl(currentUrl, oldId, currentPodId);
        action = "replaced";
      }
    } else if (pod.status === "MISSING") {
      const created = await createReplacement();
      const oldId = currentPodId;
      currentPodId = created.id;
      currentUrl = replacePodInUrl(currentUrl, oldId, currentPodId);
      action = "replaced";
    }

    await waitForStatus(currentPodId, ["RUNNING"], config.readyTimeoutMs);
    await bootApi(currentPodId);
    await waitUntilReady(currentUrl);
    await persist();
    lastBusyAt = now();
    return { apiUrl: currentUrl, podId: currentPodId, action };
  }

  async function stopIfIdle({ idleMs = config.idleMs, now: at = now() } = {}) {
    if (!config.manageGpu || !config.idleStop) return { stopped: false, reason: "disabled" };
    if (at - lastBusyAt < idleMs) return { stopped: false, reason: "busy" };
    await loadStored();
    const info = await health(currentUrl);
    if (!isReady(info) && !(await getPod(currentPodId).then((pod) => pod.status === "RUNNING").catch(() => false))) {
      return { stopped: false, reason: "already-down" };
    }
    const res = await control("POST", `/pods/${encodeURIComponent(currentPodId)}/action`, { action: "stop" });
    if (res.status !== 200) throw new Error(errorText(res.body, "RunPod stop failed"));
    return { stopped: true, podId: currentPodId };
  }

  function noteActivity() {
    lastBusyAt = now();
  }

  return {
    ensureReady,
    stopIfIdle,
    noteActivity,
    currentUrl: () => currentUrl,
    currentPodId: () => currentPodId,
  };
}

module.exports = { createRunpodManager };
