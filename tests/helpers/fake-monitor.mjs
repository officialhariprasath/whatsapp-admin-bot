// Runs the real monitor connection, recorder and control API against a scripted WhatsApp socket.
import { EventEmitter } from "node:events";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

if (!process.send || process.env.MONITOR_CAPTURE !== "ipc") process.exit(0);
const root = path.resolve(import.meta.dirname, "../../message-monitor");
const load = (f) => import(pathToFileURL(path.join(root, f)).href);
const { createConnection } = await load("src/connection.js");
const { createRecorder } = await load("src/recorder.js");
const { createServer } = await load("src/server.js");
const fx = await load("test/fixtures.js");
const { makeEventBuffer } = await import(pathToFileURL(path.join(root, "node_modules/baileys/lib/index.js")).href);

const noop = () => {};
const logger = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, child: () => logger };
let clock = null;
const send = (m) => process.connected && process.send(m);
const recorder = createRecorder({ send, now: () => clock ?? Date.now() });
const creds = { me: { ...fx.ME }, account: {} };
let sock;
const people = [fx.ALICE, fx.BOB, { ...fx.ADMIN, admin: "admin" }];
const group = (id, subject) => ({ id, subject, participants: people.map((p) => ({ id: p.lid, phoneNumber: p.pn, admin: p.admin || null })) });

const connection = createConnection({
  store: { load: () => ({ state: { creds, keys: {} }, saveCreds: noop, release: noop }), wipe: noop },
  observe: recorder.observe,
  renderQr: async () => "",
  makeSocket: () => {
    const ev = makeEventBuffer(logger);
    sock = {
      ev,
      ws: new EventEmitter(),
      connect: async () => ev.emit("connection.update", { connection: "open" }),
      destroy: async () => ev.destroy(),
      logout: async () => {},
      groupFetchAllParticipating: async () => ({ [fx.G1]: group(fx.G1, "Alpha group"), [fx.G2]: group(fx.G2, "Beta group") }),
    };
    return sock;
  },
});

const secrets = new Map();
const secretFor = (id) => secrets.get(id) || secrets.set(id, fx.newSecret()).get(id);

function build(s) {
  const o = { id: s.id, group: s.group || fx.G1, from: fx[s.from || "ALICE"], at: s.at };
  if (s.kind === "text") return fx.text(o, s.text, s.secret ? secretFor(s.id) : undefined);
  if (s.kind === "edit") return fx.edit(o, s.target, s.text);
  if (s.kind === "secretEdit") return fx.secretEdit(o, s.target, s.text, secretFor(s.target));
  if (s.kind === "delete") return fx.revoke(o, s.target, s.author && fx[s.author]);
  if (s.kind === "image") return fx.incoming({ ...o, message: { imageMessage: { caption: s.text } } });
  return fx.incoming({ ...o, messageStubType: 2 });
}

process.on("message", async (msg) => {
  recorder.receive(msg);
  if (msg.type === "stop") {
    await connection.stop();
    await recorder.idle();
    process.send({ type: "bye" }, () => process.exit(0));
  }
});
process.on("disconnect", () => process.exit(0));

// Test commands arrive on the next port up.
http
  .createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const msg = JSON.parse(raw || "{}");
    if (msg.crash) process.exit(3);
    clock = msg.now ?? null;
    for (const s of msg.messages || []) sock.ev.emit("messages.upsert", { messages: [build(s)], type: msg.offline ? "append" : "notify" });
    if (msg.close) sock.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: msg.close } }, initiatedBy: "server" } });
    if (msg.open) sock.ev.emit("connection.update", { connection: "open" });
    await recorder.idle();
    await new Promise((r) => setTimeout(r, 30));
    clock = null;
    res.end(JSON.stringify({ pid: process.pid }));
  })
  .listen(Number(process.env.MONITOR_PORT) + 1, "127.0.0.1");
createServer({ connection, token: process.env.MONITOR_TOKEN }).listen(Number(process.env.MONITOR_PORT), "127.0.0.1", () => connection.resume());
