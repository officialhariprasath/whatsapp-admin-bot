import {
  decryptMessageAddon,
  getContentType,
  getMessageAddonEnvelope,
  getMessageSecret,
  isGroupStatusMessage,
  isJidGroup,
  jidDecode,
  jidEncode,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  WAMessageStubType,
} from "baileys";

const { REVOKE, MESSAGE_EDIT } = proto.Message.ProtocolMessage.Type;
const EDIT_KINDS = new Set(["messageEdit", "eventEdit", "pollEdit"]);
const MAX_TEXT = 65536; // WhatsApp's own limit for a text message
const MAX_WAITING = 500;

const MEDIA = {
  imageMessage: "image",
  instantImageMessage: "image",
  videoMessage: "video",
  instantVideoMessage: "video",
  ptvMessage: "video",
  audioMessage: "audio",
  documentMessage: "document",
  stickerMessage: "sticker",
  stickerPackMessage: "sticker",
  audioStickerPackMessage: "sticker",
  locationMessage: "location",
  liveLocationMessage: "location",
  contactMessage: "contact",
  contactsArrayMessage: "contact",
  eventMessage: "event",
};
// Traffic that is not a message someone posted.
const IGNORED = new Set([
  "protocolMessage", "reactionMessage", "pollUpdateMessage", "encReactionMessage", "encCommentMessage",
  "encEventResponseMessage", "secretEncryptedMessage", "keepInChatMessage", "pinInChatMessage",
  "albumMessage", "placeholderMessage", "statusMentionMessage", "groupStatusMentionMessage",
  "statusNotificationMessage", "limitSharingMessage", "rootSecretDistributeMessage", "acp2SettingMessage",
  "fastRatchetKeySenderKeyDistributionMessage", "stickerSyncRmrMessage", "pollAddOptionMessage",
  "requestPhoneNumberMessage", "conditionalRevealMessage", "deviceSentMessage", "bcallMessage",
  "statusQuestionAnswerMessage", "statusStickerInteractionMessage", "statusQuotedMessage",
  "questionResponseMessage", "scheduledCallEditMessage", "splitPaymentUpdateMessage",
  "requestLocationUpdateMessage", "botPlatformRegistrationSuccessMessage", "pollCreationOptionImageMessage",
]);
// Extra copies of media that was already posted, such as the HD version of a photo.
const COPIES = new Set([
  21, 22, 23, 24, 25, // newer dual-upload kinds
  ...Object.entries(proto.MessageAssociation.AssociationType)
    .filter(([name, v]) => typeof v === "number" && /DUAL_UPLOAD|MEDIA_POLL|MOTION_PHOTO|EVENT_COVER_IMAGE/.test(name))
    .map(([, v]) => v),
]);
const WRAPPERS = ["groupMentionedMessage", "lottieStickerMessage", "spoilerMessage", "botInvokeMessage", "botForwardedMessage", "pollCreationMessageV4"];

export const toNum = (v) => {
  if (v === null || v === undefined) return 0;
  const n = typeof v === "object" && typeof v.toNumber === "function" ? v.toNumber() : Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Postgres text cannot hold NUL or unpaired surrogates. */
export function clean(v, max = MAX_TEXT) {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/\u0000/g, "");
  return (s.length > max ? `${s.slice(0, max)}…` : s).toWellFormed();
}

export function userJid(jid) {
  if (!jid || typeof jid !== "string") return null;
  const d = jidDecode(jid);
  if (!d?.user) return null;
  if (d.server === "hosted") return jidEncode(d.user, "s.whatsapp.net");
  if (d.server === "hosted.lid") return jidEncode(d.user, "lid");
  return jidNormalizedUser(jid) || null;
}

const isPn = (jid) => Boolean(jid?.endsWith("@s.whatsapp.net"));
const isLid = (jid) => Boolean(jid?.endsWith("@lid"));
const phoneOf = (...jids) => {
  const user = jids.find(isPn)?.split("@")[0];
  return user && /^\d+$/.test(user) ? `+${user}` : null;
};
const join = (parts, sep = "\n") => parts.filter((p) => typeof p === "string" && p).join(sep);

function unwrap(message) {
  let content = normalizeMessageContent(message);
  for (let i = 0; i < 4 && content; i += 1) {
    const inner = WRAPPERS.map((w) => content[w]).find((w) => w?.message);
    if (!inner) break;
    content = normalizeMessageContent(inner.message);
  }
  return content;
}

/** Returns { kind, text } for content someone posted, or null for protocol traffic. Files are never kept. */
export function describeContent(message) {
  const c = unwrap(message);
  if (!c || message.pollCreationOptionImageMessage) return null;
  const assoc = (message.messageContextInfo || c.messageContextInfo)?.messageAssociation?.associationType;
  if (assoc !== undefined && assoc !== null && COPIES.has(Number(assoc))) return null;
  const type = getContentType(c);
  if (!type || IGNORED.has(type)) return null;
  const body = c[type] || {};
  if (type === "conversation") return { kind: "text", text: clean(c.conversation) };
  if (type === "extendedTextMessage") return { kind: "text", text: clean(body.text ?? "") };
  if (type.startsWith("pollCreationMessage")) {
    const opts = (body.options || []).map((o) => `• ${o.optionName ?? ""}`);
    return { kind: "poll", text: clean(join([body.name, ...opts])) };
  }
  const kind = MEDIA[type] || "other";
  let text = body.caption || "";
  if (type === "documentMessage") text = join([body.fileName || body.title, body.caption]);
  else if (kind === "location") text = join([body.name, body.address, body.caption, body.comment], ", ");
  else if (type === "contactMessage") text = body.displayName || "";
  else if (type === "contactsArrayMessage") text = body.displayName || join((body.contacts || []).map((x) => x.displayName), ", ");
  else if (type === "eventMessage") text = join([body.name, body.description]);
  else if (type === "groupInviteMessage") text = join([body.groupName, body.caption]);
  else if (kind === "other") {
    text = [body.selectedDisplayText, body.contentText, body.title, body.body?.text, body.hydratedTemplate?.hydratedContentText, body.caption, body.comment].find((t) => typeof t === "string" && t) || "";
  }
  return { kind, text: clean(typeof text === "string" ? text : "") };
}

/**
 * Turns raw Baileys messages into audit events, in arrival order.
 * sink.send(events) delivers them; sink.lookup(groupId, waId) finds a stored original.
 */
export function createCapture({ sink, log = () => {}, now = Date.now, cacheSize = 5000, retryMs = 15000, decrypt = decryptMessageAddon }) {
  const cache = new Map();
  const directory = new Map(); // jid -> its other form
  const waiting = new Map(); // encrypted edits whose original has not arrived
  const unreadable = new Set();
  let chain = Promise.resolve();

  const bounded = (map, k, v, max) => {
    map.delete(k);
    map.set(k, v);
    if (map.size > max) map.delete(map.keys().next().value);
  };
  const learn = (a, b) => {
    if (a && b && a !== b && isPn(a) !== isPn(b)) {
      directory.set(a, b);
      directory.set(b, a);
    }
  };

  async function alternate(jid, ctx) {
    if (!jid) return null;
    if (directory.has(jid)) return directory.get(jid);
    try {
      const m = ctx.lidMapping;
      let alt = null;
      if (isPn(jid)) alt = await m?.getLIDForPN(jid, { useUSync: false });
      else if (isLid(jid)) alt = await m?.getPNForLID(jid);
      alt = userJid(alt);
      learn(jid, alt);
      return alt;
    } catch {
      return null;
    }
  }

  /** Resolves to the original, null when it is unknown, or undefined when storage did not answer. */
  async function findParent(groupId, waId, targetKey, ctx) {
    const k = `${groupId}|${waId}`;
    const hit = cache.get(k);
    if (hit) return hit;
    let p;
    try {
      const local = await ctx.secrets?.get(targetKey);
      p = local?.messageSecret ? { secret: local.messageSecret } : await sink.lookup(groupId, waId);
    } catch (err) {
      log(`lookup failed: ${err.message}`);
      return undefined;
    }
    if (p) bounded(cache, k, p, cacheSize);
    return p || null;
  }

  async function recover(h, parent, ctx) {
    if (!parent?.secret) return [];
    const opened = await openEdit(h.msg, parent, ctx);
    return opened.text !== null ? [{ ...h.event, ...opened, type: "recovered" }] : [];
  }

  function retryLater(h, ctx, attempt = 1) {
    if (attempt > 40) return;
    setTimeout(async () => {
      const parent = await findParent(h.event.groupId, h.event.targetId, null, {});
      if (parent === undefined) return retryLater(h, ctx, attempt + 1);
      const out = await recover(h, parent, ctx).catch(() => []);
      if (out.length) sink.send(out);
    }, retryMs).unref?.();
  }

  async function openEdit(msg, parent, ctx) {
    const me = ctx.me || {};
    learn(parent.senderId, parent.senderAlt);
    // No timestamp is passed: an edit outside WhatsApp's window is still worth recording.
    const result = await decrypt(
      { key: msg.key, message: msg.message },
      {
        me: { id: me.id || "", lid: me.lid || undefined },
        getParent: async () => ({ messageSecret: parent.secret }),
        lidMapping: {
          getLIDForPN: async (j) => alternate(userJid(j), ctx),
          getPNForLID: async (j) => alternate(userJid(j), ctx),
        },
      }
    );
    if (!result.ok) return { text: null, note: result.reason };
    const inner = unwrap(result.message);
    const next = describeContent(inner?.protocolMessage ? inner.protocolMessage.editedMessage : inner);
    return next ? { text: next.text, note: null } : { text: null, note: "unreadable" };
  }

  async function parse(msg, offline, ctx, receivedAt) {
    const key = msg.key;
    if (!key.id || msg.statusKind || isGroupStatusMessage(msg)) return [];
    const k = `${key.remoteJid}|${key.id}`;
    if (key.isViewOnce && !msg.message) return parseOne({ ...msg, message: { imageMessage: {} } }, offline, ctx, receivedAt);
    // Only the key exchange part decrypted; the content itself is still missing.
    if (msg.message && msg.messageStubType === WAMessageStubType.CIPHERTEXT && !getContentType(unwrap(msg.message))) msg = { ...msg, message: undefined };
    const events = await parseOne(msg, offline, ctx, receivedAt);
    if (msg.message && unreadable.delete(k) && !events.some((e) => e.type === "message" || e.type === "edit" || e.type === "delete")) {
      events.push({ type: "resolved", groupId: key.remoteJid, waId: clean(key.id, 128), receivedAt });
    }
    return events;
  }

  async function parseOne(msg, offline, ctx, receivedAt) {
    const key = msg.key;
    const content = msg.message ? unwrap(msg.message) : null;
    const pm = content?.protocolMessage;
    const env = msg.message ? getMessageAddonEnvelope(msg.message) : null;
    let body = null;
    if (!msg.message) {
      if (msg.messageStubType !== WAMessageStubType.CIPHERTEXT) return [];
    } else if (pm) {
      if ((pm.type !== REVOKE && pm.type !== MESSAGE_EDIT) || !pm.key?.id) return [];
    } else if (env) {
      if (!EDIT_KINDS.has(env.kind) || !env.targetKey?.id) return [];
    } else {
      body = describeContent(msg.message);
      if (!body) return [];
    }

    const me = ctx.me || {};
    const mePn = userJid(me.id);
    const meLid = userJid(me.lid);
    learn(mePn, meLid);
    const senderId = (key.fromMe ? mePn : userJid(key.participant || msg.participant)) || "unknown";
    let senderAlt = key.fromMe ? meLid : userJid(key.participantAlt);
    if (senderAlt === senderId) senderAlt = null;
    learn(senderId, senderAlt);
    if (!senderAlt && senderId !== "unknown") senderAlt = await alternate(senderId, ctx);

    const ts = toNum(msg.messageTimestamp);
    const base = {
      groupId: key.remoteJid,
      waId: clean(key.id, 128),
      senderId,
      senderAlt: senderAlt || null,
      senderPhone: phoneOf(senderId, senderAlt),
      senderName: clean(msg.pushName || key.participantUsername || (key.fromMe ? me.name : null) || null, 120),
      fromMe: Boolean(key.fromMe),
      at: ts > 0 ? ts * 1000 : null,
      receivedAt,
      offline,
    };

    if (!msg.message) {
      unreadable.add(`${key.remoteJid}|${key.id}`);
      if (unreadable.size > cacheSize) unreadable.delete(unreadable.values().next().value);
      return [{ ...base, type: "unreadable" }];
    }

    if (pm) {
      const target = clean(pm.key.id, 128);
      if (pm.type === REVOKE) {
        const targetSender = userJid(pm.key.participant);
        return [{ ...base, type: "delete", targetId: target, targetSender, targetSenderAlt: await alternate(targetSender, ctx) }];
      }
      const next = describeContent(pm.editedMessage);
      return [{ ...base, type: "edit", targetId: target, text: next ? next.text : null, note: next ? null : "unreadable" }];
    }

    if (env) {
      const target = clean(env.targetKey.id, 128);
      const event = { ...base, type: "edit", targetId: target, text: null, note: null };
      const parent = await findParent(base.groupId, target, env.targetKey, ctx);
      if (parent === undefined) {
        retryLater({ msg, event }, ctx);
        return [{ ...event, note: "lookup-failed" }];
      }
      if (!parent) {
        const k = `${base.groupId}|${target}`;
        bounded(waiting, k, [...(waiting.get(k) || []), { msg, event }].slice(-20), MAX_WAITING);
        return [{ ...event, note: "parent-missing" }];
      }
      if (!parent.secret) return [{ ...event, note: "secret-missing" }];
      const opened = await openEdit(msg, parent, ctx);
      return opened.note === "sender-mismatch" ? [] : [{ ...event, ...opened }];
    }

    const raw = getMessageSecret(msg.message);
    const secret = raw?.length === 32 ? Buffer.from(raw).toString("base64") : null;
    const k = `${base.groupId}|${base.waId}`;
    const parent = cache.get(k) || { secret, senderId, senderAlt: base.senderAlt };
    bounded(cache, k, parent, cacheSize);
    const out = [{ ...base, type: "message", kind: body.kind, text: body.text, secret }];
    const held = waiting.get(k);
    if (held && parent.secret) {
      waiting.delete(k);
      for (const h of held) out.push(...(await recover(h, parent, ctx)));
    }
    return out;
  }

  return {
    learnGroups(map) {
      for (const g of Object.values(map || {})) {
        for (const p of g?.participants || []) {
          const ids = [p.id, p.lid, p.phoneNumber].map(userJid).filter(Boolean);
          learn(ids.find(isPn), ids.find(isLid));
        }
      }
    },
    /** Must be called before Baileys can merge later changes into these messages. */
    handle(messages, type, ctx, recovered = false) {
      const receivedAt = now();
      const batch = (messages || []).filter((m) => isJidGroup(m?.key?.remoteJid || "")).map((m) => ({ ...m, key: { ...m.key } }));
      if (!batch.length) return chain;
      chain = chain
        .then(async () => {
          for (const m of batch) {
            try {
              const out = await parse(m, type !== "notify" || recovered, ctx, receivedAt);
              if (out.length) sink.send(out);
            } catch (err) {
              log(`capture failed: ${err.message}`);
            }
          }
        })
        .catch((err) => log(`capture failed: ${err.message}`));
      return chain;
    },
    idle: () => chain,
  };
}

/** Taps messages.upsert before the Baileys event buffer can fold edits and deletions into the original. */
export function tapUpserts(ev, fn) {
  const emit = ev.emit.bind(ev);
  ev.emit = (event, data) => {
    if (event === "messages.upsert" && data) {
      try {
        fn(data);
      } catch {
        /* never break the receive pipeline */
      }
    }
    return emit(event, data);
  };
}

/** Delivers captured events to the parent process over IPC. */
export function createIpcSink(send, { timeoutMs = 3000 } = {}) {
  const pending = new Map();
  let seq = 0;
  return {
    send: (events) => send({ type: "events", events }),
    lookup(groupId, waId) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("timed out"));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, (v, failed) => {
          clearTimeout(timer);
          if (failed) reject(new Error("storage unavailable"));
          else resolve(v);
        });
        send({ type: "lookup", id, groupId, waId });
      });
    },
    receive(msg) {
      if (msg?.type !== "found") return;
      pending.get(msg.id)?.(msg.parent || null, msg.failed);
      pending.delete(msg.id);
    },
  };
}
