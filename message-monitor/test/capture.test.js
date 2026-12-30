import assert from "node:assert/strict";
import { test } from "node:test";
import { makeEventBuffer, proto } from "baileys";
const messageAssociationTypes = proto.MessageAssociation.AssociationType;
import { createCapture, createIpcSink, describeContent } from "../src/capture.js";
import { createRecorder } from "../src/recorder.js";
import { ADMIN, ALICE, BOB, G1, G2, ME, edit, incoming, newSecret, revoke, secretEdit, text } from "./fixtures.js";

const T = Date.UTC(2026, 11, 30, 9, 0);
const ctx = { me: ME };

function setup(stored = {}) {
  const out = [];
  const logs = [];
  const cap = createCapture({
    sink: { send: (e) => out.push(...e), lookup: async (g, id) => stored[`${g}|${id}`] || null },
    log: (l) => logs.push(l),
    now: () => T + 1000,
  });
  return { out, logs, cap, feed: (m, type = "notify") => cap.handle([m], type, ctx) };
}

test("captures a text message with sender and both times", async () => {
  const s = setup();
  await s.feed(text({ id: "A", at: T }, "546 20 set"));
  assert.deepEqual(s.out[0], {
    groupId: G1, waId: "A", senderId: ALICE.lid, senderAlt: ALICE.pn, senderPhone: "+919111111111", senderName: "Alice",
    fromMe: false, at: T, receivedAt: T + 1000, offline: false, type: "message", kind: "text", text: "546 20 set", secret: null,
  });
  await s.feed(text({ id: "B", at: T }, "late"), "append");
  assert.equal(s.out[1].offline, true);
  await s.feed(text({ id: "C" }, "no time"));
  assert.equal(s.out[2].at, null);
});

test("ignores private chats, statuses, reactions and protocol traffic", async () => {
  const s = setup();
  await s.feed(text({ id: "1", group: ALICE.pn, at: T }, "dm"));
  await s.feed(text({ id: "2", group: "status@broadcast", at: T }, "status"));
  await s.feed(text({ id: "3", at: T, isGroupStatus: true }, "group status"));
  await s.feed(incoming({ id: "4", at: T, message: { reactionMessage: { key: { id: "A" }, text: "x" } } }));
  await s.feed(incoming({ id: "5", at: T, message: { protocolMessage: { type: 3, ephemeralExpiration: 100 } } }));
  await s.feed(incoming({ id: "6", at: T, message: { senderKeyDistributionMessage: { groupId: G1 } } }));
  await s.feed(incoming({ id: "7", at: T, messageStubType: 27 }));
  await s.cap.handle([null, {}, { key: {} }], "notify", ctx);
  assert.deepEqual(s.out, []);
  assert.deepEqual(s.logs, []);
});

test("records media type and caption only", () => {
  assert.deepEqual(describeContent({ imageMessage: { caption: "bill", url: "https://x" } }), { kind: "image", text: "bill" });
  assert.deepEqual(describeContent({ videoMessage: {} }), { kind: "video", text: "" });
  assert.deepEqual(describeContent({ documentWithCaptionMessage: { message: { documentMessage: { fileName: "a.pdf", caption: "c" } } } }), { kind: "document", text: "a.pdf\nc" });
  assert.deepEqual(describeContent({ ephemeralMessage: { message: { extendedTextMessage: { text: "hi" } } } }), { kind: "text", text: "hi" });
  assert.deepEqual(describeContent({ pollCreationMessageV3: { name: "Q", options: [{ optionName: "A" }] } }), { kind: "poll", text: "Q\n• A" });
  assert.deepEqual(describeContent({ lottieStickerMessage: { message: { stickerMessage: {} } } }), { kind: "sticker", text: "" });
  assert.equal(describeContent({ conversation: "a\u0000b" }).text, "ab");
  assert.equal(describeContent({ conversation: "x".repeat(70000) }).text.length, 65537);
});

test("captures edits, deletions and admin deletions", async () => {
  const s = setup();
  s.cap.learnGroups({ [G1]: { id: G1, participants: [{ id: ALICE.lid, phoneNumber: ALICE.pn }, { id: ADMIN.lid, phoneNumber: ADMIN.pn, admin: "admin" }] } });
  await s.feed(edit({ id: "E", at: T }, "A", "666 20 set"));
  await s.feed(revoke({ id: "D", at: T, alt: false }, "A"));
  await s.feed(revoke({ id: "D2", at: T, from: ADMIN }, "B", ALICE));
  assert.deepEqual([s.out[0].type, s.out[0].targetId, s.out[0].text], ["edit", "A", "666 20 set"]);
  assert.deepEqual([s.out[1].type, s.out[1].targetId, s.out[1].senderPhone], ["delete", "A", "+919111111111"]);
  assert.deepEqual([s.out[2].targetSender, s.out[2].targetSenderAlt], [ALICE.lid, ALICE.pn]);
});

test("decrypts encrypted edits, including after a restart and for own messages", async () => {
  const secret = newSecret();
  const s = setup({ [`${G1}|OLD`]: { secret: secret.toString("base64"), senderId: ALICE.lid, senderAlt: ALICE.pn } });
  await s.feed(text({ id: "A", at: T }, "one", secret));
  await s.feed(secretEdit({ id: "E1", at: T + 3600000 }, "A", "two", secret));
  await s.feed(secretEdit({ id: "E2", at: T, alt: false }, "OLD", "three", secret, ALICE.pn));
  await s.feed(text({ id: "M", at: T, fromMe: true }, "mine", secret));
  await s.feed(secretEdit({ id: "E3", at: T, fromMe: true }, "M", "mine 2", secret));
  await s.feed(secretEdit({ id: "E4", at: T }, "A", "bad", newSecret()));
  await s.feed(secretEdit({ id: "E5", at: T, group: G2 }, "A", "other group", secret));
  assert.deepEqual(s.out.map((e) => [e.waId, e.text, e.note ?? null]), [
    ["A", "one", null], ["E1", "two", null], ["E2", "three", null], ["M", "mine", null], ["E3", "mine 2", null],
    ["E4", null, "decrypt-failed"], ["E5", null, "parent-missing"],
  ]);
});

test("an encrypted edit that arrives before its original is recovered", async () => {
  const secret = newSecret();
  const s = setup();
  await s.feed(secretEdit({ id: "E", at: T }, "A", "fixed", secret));
  await s.feed(text({ id: "A", at: T }, "orig", secret));
  assert.deepEqual(s.out.map((e) => [e.type, e.text]), [["edit", null], ["message", "orig"], ["recovered", "fixed"]]);
});

test("an edit is filled in once a failed lookup succeeds", async () => {
  const secret = newSecret();
  const out = [];
  let calls = 0;
  const cap = createCapture({
    retryMs: 5,
    sink: { send: (e) => out.push(...e), lookup: async () => { if (++calls < 3) throw new Error("down"); return { secret: secret.toString("base64") }; } },
  });
  await cap.handle([secretEdit({ id: "E", at: T }, "A", "later", secret)], "notify", ctx);
  for (let i = 0; i < 100 && out.length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(out.map((e) => [e.type, e.text]), [["edit", null], ["recovered", "later"]]);
});

test("HD copies are skipped and album photos are kept", () => {
  const child = (associationType) => ({ associatedChildMessage: { message: { imageMessage: {} } }, messageContextInfo: { messageAssociation: { associationType } } });
  assert.equal(describeContent(child(messageAssociationTypes.HD_IMAGE_DUAL_UPLOAD)), null);
  assert.equal(describeContent(child(messageAssociationTypes.MEDIA_ALBUM)).kind, "image");
});

test("unreadable messages are reported and cleared when recovered", async () => {
  const s = setup();
  await s.feed(incoming({ id: "U", at: T, from: BOB, messageStubType: 2 }));
  await s.feed(incoming({ id: "U", at: T, from: BOB, message: { reactionMessage: { key: { id: "A" }, text: "x" } } }));
  assert.deepEqual(s.out.map((e) => e.type), ["unreadable", "resolved"]);
});

test("original survives when Baileys folds a deletion into the buffered message", async () => {
  const sent = [];
  const rec = createRecorder({ send: (m) => sent.push(m), now: () => T });
  const noop = () => {};
  const logger = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, child: () => logger };
  const ev = makeEventBuffer(logger);
  rec.observe.socket({ ev }, { me: ME });
  const seen = [];
  ev.on("messages.upsert", (u) => seen.push(...u.messages));
  ev.buffer();
  ev.emit("messages.upsert", { messages: [text({ id: "A", at: T }, "keep me")], type: "append" });
  const del = revoke({ id: "D", at: T }, "A");
  ev.emit("messages.upsert", { messages: [del], type: "append" });
  ev.emit("messages.update", [{ key: { ...del.key, id: "A" }, update: { message: null, messageStubType: 1, key: del.key } }]);
  ev.flush();
  await rec.idle();
  const events = sent.flatMap((m) => m.events);
  assert.deepEqual(events.map((e) => [e.type, e.text ?? null]), [["message", "keep me"], ["delete", null]]);
  assert.ok(!seen.some((m) => m.message?.conversation === "keep me"), "the buffer really did hide the original");
  ev.destroy();
});

test("a real Baileys socket delivers through the tap", async () => {
  const { default: makeWASocket, initAuthCreds } = await import("baileys");
  const { openMemoryStore } = await import("../src/memory-store.js");
  const { createCipher } = await import("../src/secrets.js");
  const { default: pino } = await import("pino");
  const { state } = openMemoryStore([], createCipher("ab".repeat(32)), () => {}).load();
  Object.assign(state.creds, initAuthCreds(), { me: { ...ME } });
  const sock = makeWASocket({ auth: state, logger: pino({ level: "silent" }), autoConnect: false });
  const sent = [];
  const rec = createRecorder({ send: (m) => sent.push(m), now: () => T });
  rec.observe.socket(sock, state.creds);
  const secret = newSecret();
  await sock.upsertMessage(text({ id: "A", at: T }, "real", secret), "append");
  await sock.upsertMessage(secretEdit({ id: "E", at: T }, "A", "real 2", secret), "append");
  await sock.upsertMessage(revoke({ id: "D", at: T }, "A"), "append");
  await rec.idle();
  assert.deepEqual(sent.flatMap((m) => m.events).map((e) => e.type), ["message", "edit", "delete"]);
  await sock.destroy();
});

test("lookup over IPC resolves and times out", async () => {
  const sent = [];
  const sink = createIpcSink((m) => sent.push(m), { timeoutMs: 20 });
  const p = sink.lookup(G1, "A");
  sink.receive({ type: "found", id: sent[0].id, parent: { secret: "s" } });
  assert.deepEqual(await p, { secret: "s" });
  const keep = setTimeout(() => {}, 100);
  await assert.rejects(sink.lookup(G1, "B"), /timed out/);
  clearTimeout(keep);
});
