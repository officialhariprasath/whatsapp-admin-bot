import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import makeWASocket, { Browsers, defaultReconnectPolicy, isJidBroadcast, makeCacheableSignalKeyStore, proto } from "baileys";
import pino from "pino";
import QRCode from "qrcode";
import { openMemoryStore } from "./memory-store.js";
import { createConnection, isLinked } from "./connection.js";
import { createCipher, loadOrCreateSecret } from "./secrets.js";
import { createRecorder } from "./recorder.js";
import { createHandler } from "./server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.MONITOR_DATA_DIR || path.join(root, "session");
const port = Number(process.env.MONITOR_PORT) || 3105;
// Hosted mode: BillMaster starts this process and keeps the session in its database.
const hosted = process.env.MONITOR_STORE === "ipc" && typeof process.send === "function";
// Attached mode: BillMaster owns this process and stores captured messages.
const attached = hosted || (process.env.MONITOR_CAPTURE === "ipc" && typeof process.send === "function");
if (!hosted) fs.mkdirSync(dataDir, { recursive: true });

const send = (msg) => process.connected && process.send(msg);
const initialRows = hosted
  ? new Promise((resolve) => process.once("message", (msg) => resolve(msg.rows || [])))
  : null;

async function openStore(cipher) {
  if (hosted) return openMemoryStore(await initialRows, cipher, (batch) => send({ type: "save", batch }));
  const { openAuthStore } = await import("./auth-store.js");
  return openAuthStore(path.join(dataDir, "auth.db"), cipher);
}

const log = (msg) => console.log(`[monitor ${new Date().toISOString()}] ${msg}`);
process.on("unhandledRejection", (err) => log(`unhandled rejection: ${err?.message || err}`));

const token = process.env.MONITOR_TOKEN || loadOrCreateSecret(path.join(dataDir, "bridge.key"));
const sessionKey = process.env.MONITOR_SESSION_KEY || loadOrCreateSecret(path.join(root, ".session.key"));
const logger = pino({ level: process.env.MONITOR_LOG_LEVEL || "silent" });
const { RECENT, FULL } = proto.HistorySync.HistorySyncType;

// Claim the port before touching the session, so a second copy exits without connecting.
let handler = null;
const server = http.createServer((req, res) => (handler ? handler(req, res) : res.writeHead(503).end()));
server.on("error", (err) => {
  log(err.code === "EADDRINUSE" ? `port ${port} is in use; another monitor is probably running` : err.message);
  process.exit(1);
});

server.listen(port, "127.0.0.1", async () => {
  const store = await openStore(createCipher(sessionKey));
  const recorder = attached ? createRecorder({ send, log }) : null;
  const connection = createConnection({
    store,
    log,
    observe: recorder?.observe,
    replacedRetries: hosted ? 3 : 0,
    renderQr: (text) => QRCode.toDataURL(text, { width: 280, margin: 2, errorCorrectionLevel: "L" }),
    makeSocket: ({ creds, keys }, { pairing } = {}) =>
      makeWASocket({
        auth: { creds, keys: makeCacheableSignalKeyStore(keys, logger) },
        logger,
        autoConnect: false,
        // Keep Baileys' own QR expiry from cutting a pairing code short.
        ...(pairing ? { qrTimeout: 240000 } : {}),
        // A pending pairing code sets creds.me early; only reconnect once linking has completed.
        reconnect: (ctx) => (isLinked(creds) ? defaultReconnectPolicy(ctx) : false),
        browser: Browsers.windows("Chrome"),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: ({ syncType }) => syncType !== RECENT && syncType !== FULL,
        shouldIgnoreJid: (jid) => Boolean(isJidBroadcast(jid)),
      }),
  });
  handler = createHandler({ connection, token });
  log(`listening on 127.0.0.1:${port}`);
  const shutdown = async () => {
    setTimeout(() => process.exit(0), 5000).unref();
    await connection.stop().catch(() => {});
    await recorder?.idle();
    store.flush?.();
    if (process.connected) process.send({ type: "bye" }, () => process.exit(0));
    else process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (attached) {
    process.on("disconnect", shutdown);
    process.on("message", (msg) => (msg?.type === "stop" ? shutdown() : recorder.receive(msg)));
  }
  connection.resume().catch((err) => log(`resume failed: ${err.message}`));
});
