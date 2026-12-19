const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { decideWhatsappAccess } = require("../access");
const { phonesMatch } = require("../phone");

describe("WhatsApp sender access", () => {
  const agent = { id: 1, phone: "6369059525" };

  it("denies unknown numbers", () => {
    const access = decideWhatsappAccess({
      from: "919000000000",
      adminPhones: "",
      agent: null,
    });
    assert.equal(access.role, "denied");
  });

  it("denies empty or junk senders", () => {
    assert.equal(decideWhatsappAccess({ from: "", adminPhones: "", agent: null }).role, "denied");
    assert.equal(decideWhatsappAccess({ from: "abc", adminPhones: "6369059525", agent: null }).role, "denied");
  });

  it("allows a registered agent even when WhatsApp adds 91", () => {
    const access = decideWhatsappAccess({
      from: "916369059525",
      adminPhones: "",
      agent,
    });
    assert.equal(access.role, "agent");
    assert.equal(access.agent.id, 1);
  });

  it("does not treat a different agent record as a match", () => {
    const access = decideWhatsappAccess({
      from: "919111111111",
      adminPhones: "",
      agent: null,
    });
    assert.equal(access.role, "denied");
  });

  it("denies a sender when the agent record phone does not match", () => {
    assert.equal(phonesMatch("919111111111", agent.phone), false);
    const access = decideWhatsappAccess({
      from: "919111111111",
      adminPhones: "",
      agent,
    });
    assert.equal(access.role, "denied");
  });

  it("allows listed admin WhatsApp numbers to see all groups", () => {
    const access = decideWhatsappAccess({
      from: "919000000001",
      adminPhones: "9000000001, 9888877777",
      agent: null,
    });
    assert.equal(access.role, "admin");
  });

  it("matches admin allow-list with or without 91", () => {
    assert.equal(
      decideWhatsappAccess({
        from: "9000000001",
        adminPhones: "+91 90000 00001",
        agent: null,
      }).role,
      "admin"
    );
  });

  it("does not grant admin access when the allow-list is empty", () => {
    const access = decideWhatsappAccess({
      from: "919000000001",
      adminPhones: "",
      agent: null,
    });
    assert.equal(access.role, "denied");
  });

  it("prefers admin allow-list over agent role", () => {
    const access = decideWhatsappAccess({
      from: "916369059525",
      adminPhones: "6369059525",
      agent,
    });
    assert.equal(access.role, "admin");
  });

  it("allows a tenant admin whose saved phone matches, scoped to their orgId", () => {
    const access = decideWhatsappAccess({
      from: "919888877777",
      adminPhones: "",
      agent: null,
      tenantAdmin: { id: 3, org_id: 7, phone: "9888877777" },
    });
    assert.equal(access.role, "admin");
    assert.equal(access.orgId, 7);
  });
});
