import crypto from "node:crypto";
import http from "node:http";

const MAX_BODY = 2048;
const digest = (v) => crypto.createHash("sha256").update(String(v)).digest();
const fail = (status, message) => Object.assign(new Error(message), { status });

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) throw fail(413, "Request too large.");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") || {};
  } catch {
    throw fail(400, "Invalid request.");
  }
}

/** Private control API used only by the BillMaster server. */
export const createServer = (opts) => http.createServer(createHandler(opts));

export function createHandler({ connection, token }) {
  const expected = digest(token);
  const routes = {
    "GET /status": () => connection.snapshot(),
    "POST /connect": () => connection.start(),
    "POST /pair": async (req) => connection.pair((await readJson(req)).phone),
    "POST /cancel": () => connection.cancel(),
    "POST /logout": () => connection.logout(),
    "POST /groups/refresh": () => connection.refreshGroups(),
  };
  return async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (!crypto.timingSafeEqual(digest(req.headers["x-monitor-token"] || ""), expected)) {
      req.resume();
      return send(401, { error: "Unauthorized" });
    }
    const key = `${req.method} ${req.url}`;
    const handler = routes[key];
    if (key !== "POST /pair") req.resume();
    if (!handler) return send(404, { error: "Not found" });
    try {
      send(200, await handler(req));
    } catch (err) {
      if ([400, 409, 413, 429].includes(err.status)) return send(err.status, { error: err.message });
      console.error(`[monitor] ${req.url}: ${err.message}`);
      send(500, { error: "The monitoring service hit an error." });
    }
  };
}
