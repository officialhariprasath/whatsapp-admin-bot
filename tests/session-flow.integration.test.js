const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const BASE = process.env.TEST_BASE_URL || "http://localhost:3000";
const AGENT_FROM = "916369059525";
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
  assert.equal(res.status, 200, "Start the local server with WHATSAPP_STUB=1");
  return res.json();
}

async function lastMessage() {
  const box = await readOutbox();
  return box[box.length - 1];
}

async function endAgentSession() {
  await postWebhook({
    from: AGENT_FROM,
    type: "text",
    text: { body: "/end" },
  });
}

describe("session flow: one active + persisted group pick", () => {
  before(async () => {
    const ping = await fetch(BASE + "/api/test/whatsapp-outbox");
    assert.equal(ping.status, 200, "Start the local server with WHATSAPP_STUB=1");
    await clearOutbox();
    await endAgentSession();
    await clearOutbox();
  });

  after(async () => {
    await endAgentSession();
    await clearOutbox();
  });

  it("keeps the group pick after a simulated restart and starts the slot", async () => {
    await clearOutbox();
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "GROUP_BA123" } },
    });
    const afterGroup = await lastMessage();
    assert.equal(afterGroup.type, "list");

    const forget = await fetch(BASE + "/api/test/forget-user-state", { method: "POST" });
    assert.equal(forget.status, 200, "Test helper must clear only in-memory state");

    await clearOutbox();
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "TIME_1PM" } },
    });
    const started = await lastMessage();
    assert.equal(started.type, "text");
    assert.match(String(started.body || ""), /Session started/i);
    assert.doesNotMatch(String(started.body || ""), /already active|already have an active/i);

    await endAgentSession();
  });

  it("blocks a second person from taking the same group and time", async () => {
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
    let msg = await lastMessage();
    assert.match(String(msg.body || ""), /Session started/i);

    await clearOutbox();
    await postWebhook({
      from: ADMIN_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "GROUP_BA123" } },
    });
    await postWebhook({
      from: ADMIN_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "TIME_8PM" } },
    });
    msg = await lastMessage();
    assert.equal(msg.type, "text");
    assert.match(String(msg.body || ""), /already active/i);
    assert.doesNotMatch(String(msg.body || ""), /Session started/i);

    await endAgentSession();
    await postWebhook({
      from: ADMIN_FROM,
      type: "text",
      text: { body: "/end" },
    });
  });

  it("blocks a second active session for the same WhatsApp number", async () => {
    await clearOutbox();
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "GROUP_BA123" } },
    });
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "TIME_3PM" } },
    });
    let msg = await lastMessage();
    assert.match(String(msg.body || ""), /Session started/i);

    await clearOutbox();
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "GROUP_BA123" } },
    });
    await postWebhook({
      from: AGENT_FROM,
      type: "interactive",
      interactive: { list_reply: { id: "TIME_6PM" } },
    });
    msg = await lastMessage();
    assert.equal(msg.type, "text");
    assert.match(String(msg.body || ""), /already have an active session/i);
    assert.doesNotMatch(String(msg.body || ""), /Session started/i);

    await endAgentSession();
  });
});
