const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const AGENT_FROM = "916369059525";
const UNKNOWN_FROM = "919000000111";
const ADMIN_FROM = "919000000001";

function webhookPayload(message) {
  return {
    entry: [{ changes: [{ value: { messages: [message] } }] }],
  };
}

async function postWebhook(message) {
  const res = await fetch(BASE + "/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(webhookPayload(message)),
  });
  // The webhook replies before processing; wait for the background work to finish.
  await fetch(BASE + "/api/test/webhook-drain", { method: "POST" });
  return res;
}

async function clearOutbox() {
  await fetch(BASE + "/api/test/whatsapp-outbox/clear", { method: "POST" });
}

async function readOutbox() {
  const res = await fetch(BASE + "/api/test/whatsapp-outbox");
  assert.equal(res.status, 200, "WhatsApp stub must be enabled for webhook tests");
  return res.json();
}

async function lastMessage() {
  const box = await readOutbox();
  return box[box.length - 1];
}

describe("WhatsApp access and phone matching", () => {
  before(async () => {
    const ping = await fetch(BASE + "/api/test/whatsapp-outbox");
    assert.equal(ping.status, 200, "Start the local server with WHATSAPP_STUB=1");
    await clearOutbox();
  });

  after(async () => {
    await postWebhook({
      from: AGENT_FROM,
      type: "text",
      text: { body: "/end" },
    });
    await postWebhook({
      from: ADMIN_FROM,
      type: "text",
      text: { body: "/end" },
    });
  });

  it("denies /start from an unknown number and does not list groups", async () => {
    await clearOutbox();
    const res = await postWebhook({
      from: UNKNOWN_FROM,
      type: "text",
      text: { body: "/start" },
    });
    assert.equal(res.status, 200);
    const msg = await lastMessage();
    assert.equal(msg.type, "text");
    assert.match(msg.body, /not registered/i);
    assert.equal(
      (await readOutbox()).some((m) => m.type === "list"),
      false
    );
  });

  it("denies a guessed group pick from an unknown number", async () => {
    await clearOutbox();
    const res = await postWebhook({
      from: UNKNOWN_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "GROUP_THOMAS-030" } },
    });
    assert.equal(res.status, 200);
    const msg = await lastMessage();
    assert.equal(msg.type, "text");
    assert.match(msg.body, /not registered/i);
  });

  it("shows a registered agent only assigned groups when WhatsApp sends 91", async () => {
    await clearOutbox();
    const res = await postWebhook({
      from: AGENT_FROM,
      type: "text",
      text: { body: "/start" },
    });
    assert.equal(res.status, 200);
    const msg = await lastMessage();
    assert.equal(msg.type, "list");
    const codes = (msg.rows || []).map((r) => r.title);
    assert.deepEqual(codes, ["BA123"]);
    assert.equal(codes.includes("THOMAS-030"), false);
  });

  it("shows the same assigned groups for a 10-digit agent sender", async () => {
    await clearOutbox();
    await postWebhook({
      from: "6369059525",
      type: "text",
      text: { body: "/start" },
    });
    const msg = await lastMessage();
    assert.equal(msg.type, "list");
    assert.deepEqual(
      (msg.rows || []).map((r) => r.title),
      ["BA123"]
    );
  });

  it("blocks an agent from opening an unassigned group", async () => {
    await clearOutbox();
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "GROUP_THOMAS-030" } },
    });
    const msg = await lastMessage();
    assert.equal(msg.type, "text");
    assert.match(msg.body, /not assigned/i);
  });

  it("lets an agent open an assigned group and see times", async () => {
    await clearOutbox();
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "GROUP_BA123" } },
    });
    const msg = await lastMessage();
    assert.equal(msg.type, "list");
    assert.match(msg.title, /BA123/);
  });

  it("blocks an unknown number from starting a session with a guessed slot", async () => {
    await clearOutbox();
    await postWebhook({
      from: UNKNOWN_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "GROUP_BA123" } },
    });
    await postWebhook({
      from: UNKNOWN_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "TIME_1PM" } },
    });
    const box = await readOutbox();
    assert.equal(
      box.some((m) => /Session started/i.test(m.body || "")),
      false
    );
    assert.equal(
      box.some((m) => /not registered/i.test(m.body || "")),
      true
    );
  });

  it("shows all groups to a listed admin WhatsApp number", async () => {
    await clearOutbox();
    await postWebhook({
      from: ADMIN_FROM,
      type: "text",
      text: { body: "/start" },
    });
    const msg = await lastMessage();
    assert.equal(msg.type, "list");
    const codes = (msg.rows || []).map((r) => r.title).sort();
    assert.deepEqual(codes, ["BA123", "THOMAS-030"]);
  });

  it("tells an assigned-looking agent with no groups that none are available", async () => {
    const loginRes = await fetch(BASE + "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", identifier: "admin", password: "admin123" }),
    });
    const login = await loginRes.json();
    const createdRes = await fetch(BASE + "/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-token": login.token },
      body: JSON.stringify({ phone: "9000000088", username: "agent88", password: "agent-pass-88" }),
    });
    const created = await createdRes.json();
    assert.equal(createdRes.status, 200, created.error || "failed to create temp agent");
    try {
      await clearOutbox();
      const res = await postWebhook({
        from: "919000000088",
        type: "text",
        text: { body: "/start" },
      });
      assert.equal(res.status, 200);
      const msg = await lastMessage();
      assert.equal(msg.type, "text");
      assert.match(msg.body, /No groups available/i);
    } finally {
      if (created?.agent?.id) {
        await fetch(BASE + `/api/agents/${created.agent.id}`, {
          method: "DELETE",
          headers: { "x-auth-token": login.token },
        });
      }
    }
  });

  it("denies /end and free text from an unknown number", async () => {
    await clearOutbox();
    await postWebhook({
      from: UNKNOWN_FROM,
      type: "text",
      text: { body: "/end" },
    });
    let msg = await lastMessage();
    assert.equal(msg.type, "text");
    assert.match(msg.body, /not registered/i);

    await clearOutbox();
    await postWebhook({
      from: UNKNOWN_FROM,
      type: "text",
      text: { body: "some lottery text" },
    });
    msg = await lastMessage();
    assert.equal(msg.type, "text");
    assert.match(msg.body, /not registered/i);
  });

  it("lets a matched agent start an assigned slot", async () => {
    await clearOutbox();
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "GROUP_BA123" } },
    });
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "TIME_8PM" } },
    });
    const box = await readOutbox();
    const started = box.find((m) => /Session started|already active/i.test(m.body || ""));
    assert.ok(started, "agent should be allowed to start or see the slot busy");
    await postWebhook({
      from: AGENT_FROM,
      type: "text",
      text: { body: "/end" },
    });
  });

  it("still denies a different unknown number when an admin allow-list exists", async () => {
    await clearOutbox();
    await postWebhook({
      from: "918888888888",
      type: "text",
      text: { body: "/START" },
    });
    const msg = await lastMessage();
    assert.equal(msg.type, "text");
    assert.match(msg.body, /not registered/i);
  });
});
