const { createHash, randomUUID } = require("crypto");
const { initFirebase } = require("./firebaseAuthState");

const COLLECTION = (process.env.OUTBOUND_IDEMPOTENCY_COLLECTION || "crm_agent_outbound_idempotency").trim();
const SEMANTIC_WINDOW_MS = Math.max(60_000, Number(process.env.OUTBOUND_SEMANTIC_DEDUP_SECONDS || 900) * 1000);
const SENDING_STALE_MS = Math.max(30_000, Number(process.env.OUTBOUND_SENDING_STALE_SECONDS || 120) * 1000);
const EXPLICIT_TTL_MS = 8 * 24 * 60 * 60 * 1000;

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

async function claimOutbound(input) {
  const db = initFirebase();
  if (!db) return { claimed: true, token: null, storage: false };
  const identity = claimIdentity(input);
  const ref = db.collection(COLLECTION).doc(identity.id);
  const token = randomUUID();
  const now = Date.now();
  const result = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const data = snapshot.exists ? snapshot.data() || {} : {};
    const updatedAt = millis(data.updatedAt);
    if (data.status === "sent" && (identity.explicit || now - updatedAt < SEMANTIC_WINDOW_MS)) {
      return { claimed: false, duplicate: true, pending: false, token: null, storage: true };
    }
    if (data.status === "sending" && now - updatedAt < SENDING_STALE_MS) {
      return { claimed: false, duplicate: false, pending: true, token: null, storage: true };
    }
    transaction.set(ref, {
      status: "sending",
      token,
      explicit: identity.explicit,
      identity: identity.identity,
      requestId: identity.requestId,
      textHash: identity.textHash,
      updatedAt: new Date(now),
      expiresAt: new Date(now + (identity.explicit ? EXPLICIT_TTL_MS : SEMANTIC_WINDOW_MS)),
    }, { merge: true });
    return { claimed: true, duplicate: false, pending: false, token, storage: true, ref };
  });
  return { ...result, ref: result.claimed ? ref : undefined };
}

async function finishOutbound(claim, sent) {
  if (!claim?.storage || !claim?.ref || !claim?.token) return;
  const db = initFirebase();
  if (!db) return;
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(claim.ref);
    if (!snapshot.exists || snapshot.data()?.token !== claim.token) return;
    transaction.set(claim.ref, {
      status: sent?.ok ? "sent" : "failed",
      messageId: sent?.messageId || null,
      error: sent?.ok ? null : String(sent?.error || "send_failed").slice(0, 300),
      updatedAt: new Date(),
    }, { merge: true });
  });
}

module.exports = {
  claimIdentity,
  claimOutbound,
  finishOutbound,
  SEMANTIC_WINDOW_MS,
};
