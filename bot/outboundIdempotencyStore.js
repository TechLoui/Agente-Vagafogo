const { createHash, randomUUID } = require("crypto");
const { initFirebase } = require("./firebaseAuthState");

const COLLECTION = (process.env.OUTBOUND_IDEMPOTENCY_COLLECTION || "crm_agent_outbound_idempotency").trim();
const SEMANTIC_WINDOW_MS = Math.max(60_000, Number(process.env.OUTBOUND_SEMANTIC_DEDUP_SECONDS || 900) * 1000);
const SENDING_STALE_MS = Math.max(30_000, Number(process.env.OUTBOUND_SENDING_STALE_SECONDS || 120) * 1000);
const EXPLICIT_TTL_MS = 8 * 24 * 60 * 60 * 1000;
const CHAT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const millis = (value) => {
  if (typeof value?.toMillis === "function") return Number(value.toMillis());
  if (typeof value?.toDate === "function") return Number(value.toDate().getTime());
  const parsed = new Date(value || 0).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
};

const digest = (value) => createHash("sha256").update(String(value)).digest("hex");

function claimIdentity({ requestId, identity, text }) {
  const explicit = Boolean(String(requestId || "").trim());
  const stableIdentity = String(identity || "unknown").trim().toLowerCase();
  const stableRequest = explicit
    ? String(requestId).trim()
    : `semantic:${digest(String(text || "").trim())}`;
  return {
    explicit,
    id: digest(`outbound:v1\0${stableIdentity}\0${stableRequest}`),
    identity: stableIdentity,
    requestId: explicit ? stableRequest : null,
    textHash: digest(String(text || "").trim()),
  };
}

function createOutboundIdempotencyStore({ getDb = initFirebase, now = () => Date.now() } = {}) {
async function claimOutbound(input) {
  const db = getDb();
  if (!db) return { claimed: false, duplicate: false, storage: false, error: "OUTBOUND_RECEIPTS_UNAVAILABLE" };
  const identity = claimIdentity(input);
  const ref = db.collection(COLLECTION).doc(identity.id);
  const token = randomUUID();
  const currentTime = now();
  const result = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const data = snapshot.exists ? snapshot.data() || {} : {};
    const updatedAt = millis(data.updatedAt);
    if (identity.explicit && ["sent", "sending"].includes(data.status)
      && data.textHash && data.textHash !== identity.textHash) {
      return { claimed: false, duplicate: false, storage: true, error: "IDEMPOTENCY_PAYLOAD_MISMATCH" };
    }
    if (data.status === "sent" && (identity.explicit || currentTime - updatedAt < SEMANTIC_WINDOW_MS)) {
      return { claimed: false, duplicate: true, pending: false, token: null, receiptToken: data.token, storage: true,
        receipt: { messageId: data.messageId || null, sentAt: millis(data.sentAt || data.updatedAt),
          record: data.conversationRecord || null } };
    }
    if (data.status === "sending" && currentTime - updatedAt < SENDING_STALE_MS) {
      return { claimed: false, duplicate: false, pending: true, token: null, storage: true };
    }
    transaction.set(ref, {
      status: "sending",
      token,
      explicit: identity.explicit,
      identity: identity.identity,
      requestId: identity.requestId,
      textHash: identity.textHash,
      messageId: null,
      sentAt: null,
      conversationRecorded: null,
      conversationRecord: null,
      updatedAt: new Date(currentTime),
      expiresAt: new Date(currentTime + (identity.explicit ? EXPLICIT_TTL_MS : SEMANTIC_WINDOW_MS)),
    }, { merge: true });
    return { claimed: true, duplicate: false, pending: false, token, storage: true, ref };
  });
  return { ...result, ref: result.claimed || result.duplicate ? ref : undefined };
}

async function finishOutbound(claim, sent, conversationRecord = null) {
  if (!claim?.storage || !claim?.ref || !claim?.token) return;
  const db = getDb();
  if (!db) return;
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(claim.ref);
    if (!snapshot.exists || snapshot.data()?.token !== claim.token) return;
    transaction.set(claim.ref, {
      status: sent?.ok ? "sent" : "failed",
      messageId: sent?.messageId || null,
      error: sent?.ok ? null : String(sent?.error || "send_failed").slice(0, 300),
      sentAt: sent?.ok ? new Date(conversationRecord?.recordedAt || now()) : null,
      jid: conversationRecord?.jid || null,
      conversationRecorded: sent?.ok && conversationRecord ? false : null,
      conversationRecord: sent?.ok ? conversationRecord : null,
      // Texto de recuperação nunca fica armazenado por mais que o Chat.
      ...(sent?.ok && conversationRecord ? { expiresAt: new Date(now() + CHAT_TTL_MS) } : {}),
      updatedAt: new Date(now()),
    }, { merge: true });
  });
}

async function markConversationRecorded(claim) {
  if (!claim?.storage || !claim?.ref) return;
  const db = getDb();
  if (!db) return;
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(claim.ref);
    if (!snapshot.exists || snapshot.data()?.status !== "sent"
      || snapshot.data()?.token !== (claim.token || claim.receiptToken)) return;
    transaction.set(claim.ref, { conversationRecorded: true, conversationRecord: null }, { merge: true });
  });
}

async function pendingConversationRecords(limit = 100) {
  const db = getDb();
  if (!db) return [];
  const snapshot = await db.collection(COLLECTION).where("conversationRecorded", "==", false).limit(limit).get();
  return snapshot.docs.filter((doc) => doc.data()?.status === "sent" && doc.data()?.conversationRecord)
    .map((doc) => ({ storage: true, ref: doc.ref, receiptToken: doc.data().token,
      receipt: { messageId: doc.data().messageId || null, sentAt: millis(doc.data().sentAt),
        record: doc.data().conversationRecord } }));
}

async function outboundStatus(requestId) {
  const db = getDb();
  if (!db) throw new Error("OUTBOUND_RECEIPTS_UNAVAILABLE");
  const snapshot = await db.collection(COLLECTION).where("requestId", "==", String(requestId).trim().slice(0, 160)).limit(10).get();
  const receipts = snapshot.docs.map((doc) => doc.data() || {});
  const receipt = receipts.find((item) => item.status === "sent") || receipts.sort((a, b) => millis(b.updatedAt) - millis(a.updatedAt))[0];
  if (!receipt) return { status: "notfound", messageId: null, jid: null, sentAt: null };
  return { status: receipt.status, messageId: receipt.messageId || null,
    jid: receipt.jid || receipt.conversationRecord?.jid || null,
    sentAt: millis(receipt.sentAt) ? new Date(millis(receipt.sentAt)).toISOString() : null };
}

async function prepareConversationRestore({ requestId, identity, text, record, messageId, sentAt }) {
  const db = getDb();
  if (!db) throw new Error("OUTBOUND_RECEIPTS_UNAVAILABLE");
  const key = claimIdentity({ requestId, identity, text });
  const ref = db.collection(COLLECTION).doc(key.id);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const data = snapshot.exists ? snapshot.data() || {} : {};
    if (data.status !== "sent") throw new Error("OUTBOUND_RECEIPT_NOT_SENT");
    if (data.textHash && data.textHash !== key.textHash) throw new Error("OUTBOUND_RECEIPT_TEXT_MISMATCH");
    if (data.messageId && messageId && data.messageId !== messageId) throw new Error("OUTBOUND_RECEIPT_MESSAGE_MISMATCH");
    const originalTime = millis(data.sentAt) || millis(sentAt) || millis(data.updatedAt);
    if (!originalTime || originalTime <= now() - CHAT_TTL_MS || originalTime > now() + 60_000) {
      throw new Error("OUTBOUND_HISTORY_DATE_INVALID");
    }
    const actualMessageId = data.messageId || messageId || null;
    const restored = { ...record, sourceId: String(requestId), recordedAt: originalTime,
      ...(actualMessageId ? { whatsappMessageId: actualMessageId } : {}) };
    transaction.set(ref, { jid: restored.jid, messageId: actualMessageId, sentAt: new Date(originalTime),
      conversationRecorded: false, conversationRecord: restored,
      expiresAt: new Date(originalTime + CHAT_TTL_MS) }, { merge: true });
    return { storage: true, ref, receiptToken: data.token,
      receipt: { messageId: actualMessageId, sentAt: originalTime, record: restored } };
  });
}

return {
  claimIdentity,
  claimOutbound,
  finishOutbound,
  markConversationRecorded,
  pendingConversationRecords,
  outboundStatus,
  prepareConversationRestore,
  SEMANTIC_WINDOW_MS,
};
}

module.exports = { ...createOutboundIdempotencyStore(), createOutboundIdempotencyStore };
