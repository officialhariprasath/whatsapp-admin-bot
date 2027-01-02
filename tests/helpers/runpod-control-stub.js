const http = require("node:http");

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function startRunpodControlStub({
  accountKey = "acct-test-key",
  processKey = "process-test-key",
  podId = "podold123456",
} = {}) {
  const pods = new Map();
  const health = new Map();
  const state = {
    accountKey,
    processKey,
    startFails: false,
    created: [],
    actions: [],
    execs: [],
    nextId: 1,
    uvicornRunning: true,
    execNotReady: 0,
  };

  function proxyUrl(id) {
    return `http://127.0.0.1:${proxyPort}/${id}`;
  }

  function makePod(id, status = "RUNNING") {
    return {
      id,
      name: `pod-${id}`,
      status,
      image: "runpod/pytorch:3.1.1-cu1320-torch280-ubuntu2404",
      cloud: "SECURE",
      dataCenterId: "CA-MTL-1",
      ports: ["8888/http", "8000/http", "22/tcp"],
      disk: 50,
      gpu: { id: "NVIDIA A40", count: 1 },
      mounts: { network: [{ volumeId: "hg4o1nzaxh", path: "/workspace" }] },
      actions: status === "RUNNING" ? ["stop", "restart", "terminate"] : ["start", "terminate"],
    };
  }

  pods.set(podId, makePod(podId, "RUNNING"));
  health.set(podId, { ok: true, model_loaded: true, error: null, up: true });

  const proxy = http.createServer((req, res) => {
    const match = String(req.url || "").match(/^\/([^/]+)\/health$/);
    const id = match ? match[1] : "";
    const current = health.get(id);
    res.setHeader("Content-Type", "application/json");
    if (!current || !current.up) {
      res.statusCode = 502;
      res.end(JSON.stringify({ error: "down" }));
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: current.ok, model_loaded: current.model_loaded, error: current.error }));
  });
  const proxyPort = await listen(proxy);

  const control = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(body == null ? "" : JSON.stringify(body));
    };
    const auth = String(req.headers.authorization || "");
    if (auth !== `Bearer ${state.accountKey}`) return send(401, { error: "unauthorized" });

    if (req.method === "GET" && req.url === "/pods") {
      return send(200, { pods: [...pods.values()] });
    }

    const getMatch = String(req.url || "").match(/^\/pods\/([^/]+)$/);
    if (req.method === "GET" && getMatch) {
      const pod = pods.get(getMatch[1]);
      if (!pod) return send(404, { error: "not found" });
      return send(200, pod);
    }

    const actionMatch = String(req.url || "").match(/^\/pods\/([^/]+)\/action$/);
    if (req.method === "POST" && actionMatch) {
      const body = await readJson(req);
      const id = actionMatch[1];
      const pod = pods.get(id);
      state.actions.push({ id, action: body.action });
      if (!pod) return send(404, { error: "not found" });
      if (body.action === "start") {
        if (state.startFails) return send(400, { error: "There are not enough free GPUs on the host machine to start this pod." });
        pod.status = "RUNNING";
        pod.actions = ["stop", "restart", "terminate"];
        health.set(id, { ok: false, model_loaded: false, error: null, up: false });
        state.uvicornRunning = false;
        return send(200, pod);
      }
      if (body.action === "stop") {
        pod.status = "EXITED";
        pod.actions = ["start", "terminate"];
        health.set(id, { ok: false, model_loaded: false, error: null, up: false });
        state.uvicornRunning = false;
        return send(200, pod);
      }
      return send(409, { error: "invalid action" });
    }

    if (req.method === "POST" && req.url === "/pods") {
      const body = await readJson(req);
      const id = `podnew${state.nextId++}xxxx`;
      const pod = makePod(id, "RUNNING");
      pod.gpu = { id: body?.gpu?.id || "NVIDIA A40", count: 1 };
      pods.set(id, pod);
      health.set(id, { ok: false, model_loaded: false, error: null, up: false });
      state.uvicornRunning = false;
      state.created.push({ id, body });
      return send(201, pod);
    }

    const execMatch = String(req.url || "").match(/^\/pods\/([^/]+)\/exec$/);
    if (req.method === "POST" && execMatch) {
      const body = await readJson(req);
      const id = execMatch[1];
      state.execs.push({ id, command: body.command });
      if (state.execNotReady > 0) {
        state.execNotReady -= 1;
        return send(409, { error: "container starting" });
      }
      const cmd = JSON.stringify(body.command || []);
      if (cmd.includes("pgrep")) {
        const listed = state.uvicornRunning
          ? "320 /workspace/venvs/qwen-env/bin/python -m uvicorn runpod_api:app --host 0.0.0.0 --port 8000"
          : "1517 sh -c pgrep -af 'python -m uvicorn runpod_api:app' || true";
        return send(200, { stdout: listed, stderr: "", exitCode: 0, timedOut: false });
      }
      if (cmd.includes("nohup") && cmd.includes("python -m uvicorn")) {
        state.uvicornRunning = true;
        health.set(id, { ok: true, model_loaded: true, error: null, up: true });
      }
      return send(200, { stdout: "STARTED", stderr: "", exitCode: 0, timedOut: false });
    }

    if (req.method === "DELETE" && getMatch) {
      pods.delete(getMatch[1]);
      health.delete(getMatch[1]);
      res.statusCode = 204;
      res.end();
      return;
    }

    send(404, { error: "not found" });
  });
  const controlPort = await listen(control);

  return {
    state,
    pods,
    health,
    podId,
    proxyUrl,
    controlUrl: `http://127.0.0.1:${controlPort}`,
    setPodStatus(id, status) {
      const pod = pods.get(id);
      pod.status = status;
      pod.actions = status === "RUNNING" ? ["stop", "restart", "terminate"] : ["start", "terminate"];
      health.set(id, {
        ok: status === "RUNNING" && health.get(id)?.model_loaded,
        model_loaded: status === "RUNNING" && Boolean(health.get(id)?.model_loaded),
        error: null,
        up: status === "RUNNING" && Boolean(health.get(id)?.up),
      });
    },
    close: async () => {
      await Promise.all([
        new Promise((resolve, reject) => control.close((err) => (err ? reject(err) : resolve()))),
        new Promise((resolve, reject) => proxy.close((err) => (err ? reject(err) : resolve()))),
      ]);
    },
  };
}

module.exports = { startRunpodControlStub };
