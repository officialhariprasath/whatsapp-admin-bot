import { createCapture, createIpcSink, tapUpserts } from "./capture.js";

/** Connects the WhatsApp connection's hooks to the parent process that stores the audit trail. */
export function createRecorder({ send, log, now = Date.now }) {
  const sink = createIpcSink(send);
  const capture = createCapture({ sink, log, now });
  return {
    observe: {
      socket(sock, creds) {
        tapUpserts(sock.ev, ({ messages, type, requestId }) =>
          capture.handle(messages, type, { me: creds.me, lidMapping: sock.signalRepository?.lidMapping, secrets: sock.messageSecretStore }, Boolean(requestId))
        );
      },
      groups(groups, map) {
        capture.learnGroups(map);
        send({ type: "groups", groups });
      },
      link(state, reason) {
        send({ type: "link", state, reason, at: now() });
      },
    },
    receive: sink.receive,
    idle: capture.idle,
  };
}
