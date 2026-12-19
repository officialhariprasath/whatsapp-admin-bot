const { isListedPhone, canonicalPhone, phonesMatch } = require("./phone");

function decideWhatsappAccess({ from, adminPhones, agent, tenantAdmin }) {
  if (!canonicalPhone(from)) {
    return { role: "denied" };
  }
  if (isListedPhone(from, adminPhones)) {
    return { role: "admin", orgId: null };
  }
  if (tenantAdmin && phonesMatch(from, tenantAdmin.phone)) {
    return { role: "admin", orgId: tenantAdmin.org_id, tenantAdmin };
  }
  if (agent && phonesMatch(from, agent.phone)) {
    return { role: "agent", agent };
  }
  return { role: "denied" };
}

module.exports = { decideWhatsappAccess };
