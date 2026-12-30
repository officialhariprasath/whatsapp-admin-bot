import crypto from "node:crypto";
import { cleanMessage, messageSecretCrypto, proto } from "baileys";

export const ME = { id: "919000000001:5@s.whatsapp.net", lid: "100000000001:5@lid", name: "Monitor" };
export const ALICE = { lid: "200000000001@lid", pn: "919111111111@s.whatsapp.net", name: "Alice" };
export const BOB = { lid: "200000000002@lid", pn: "919222222222@s.whatsapp.net", name: "Bob" };
export const ADMIN = { lid: "200000000003@lid", pn: "919333333333@s.whatsapp.net", name: "Owner" };
export const G1 = "120363000000000001@g.us";
export const G2 = "120363000000000002@g.us";

const wire = (m) => proto.Message.decode(proto.Message.encode(m).finish());

/** Builds a message the way Baileys hands it over after decrypting it. */
export function incoming({ id, group = G1, from = ALICE, at, message, fromMe = false, alt = true, ...rest }) {
  const msg = {
    key: { remoteJid: group, id, fromMe, participant: fromMe ? ME.lid : from.lid, participantAlt: fromMe || !alt ? undefined : from.pn },
    messageTimestamp: at === undefined ? undefined : Math.floor(at / 1000),
    pushName: fromMe ? ME.name : from.name,
    message: message ? wire(message) : undefined,
    ...rest,
  };
  cleanMessage(msg, ME.id, ME.lid);
  return msg;
}

export const text = (o, body, secret) =>
  incoming({ ...o, message: { conversation: body, ...(secret ? { messageContextInfo: { messageSecret: secret } } : {}) } });

export const edit = (o, target, body) =>
  incoming({
    ...o,
    message: { editedMessage: { message: { protocolMessage: { type: 14, key: { remoteJid: o.group || G1, id: target, fromMe: true }, editedMessage: { conversation: body } } } } },
  });

export const revoke = (o, target, author) =>
  incoming({
    ...o,
    message: { protocolMessage: { type: 0, key: { remoteJid: o.group || G1, id: target, fromMe: !author, ...(author ? { participant: author.lid } : {}) } } },
  });

export const newSecret = () => crypto.randomBytes(32);

export function secretEdit(o, target, body, secret, signer) {
  const who = signer || (o.fromMe ? "100000000001@lid" : (o.from || ALICE).lid);
  const key = { remoteJid: o.group || G1, id: target, fromMe: true };
  const plain = proto.Message.encode({ protocolMessage: { type: 14, key, editedMessage: { extendedTextMessage: { text: body } } } }).finish();
  const iv = crypto.randomBytes(12);
  const encPayload = messageSecretCrypto.encryptAddon(plain, secret, iv, target, { originalSender: who, addonSender: who }, "Message Edit");
  return incoming({ ...o, message: { secretEncryptedMessage: { targetMessageKey: key, encPayload, encIv: iv, secretEncType: 2 } } });
}
