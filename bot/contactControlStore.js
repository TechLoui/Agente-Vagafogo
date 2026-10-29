/** Controle persistente por contato. Guarda o modo, nunca mensagens. */

const { initFirebase } = require("./firebaseAuthState");
const { shouldActivateHumanHandoff, handoffEpisodeTimestamp } = require("./humanHandoffAlerts");

const COLLECTION =
  (process.env.CONTACT_CONTROLS_COLLECTION || "crm_agent_contact_controls").trim() ||
  "crm_agent_contact_controls";

const fixId = (id) => String(id).replace(/\//g, "__").replace(/:/g, "-");

function col() {
  const db = initFirebase();
  return db ? db.collection(COLLECTION) : null;
}

async function loadAll() {
  const collection = col();
  if (!collection) throw new Error("CONTACT_CONTROLS_STORAGE_UNAVAILABLE");
  try {
    const snap = await collection.get();
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() })).filter((item) => item.jid);
  } catch (error) {
    console.error("[contact-controls] loadAll:", error?.message || error);
    throw error;
  }
}

function buildRecord(jid, mode, extra = {}) {
  if (!["bot", "human", "blocked"].includes(mode)) throw new Error("CONTACT_MODE_INVALID");
  return {
    jid,
    mode,
    phone: extra.phone || null,
    name: extra.name || null,
    reason: extra.reason || null,
    updatedAt: Date.now(),
    updatedBy: extra.updatedBy || null,
    handoffPending: extra.handoffPending === true,
    handoffRequestedAt: Number.isFinite(Number(extra.handoffRequestedAt)) && Number(extra.handoffRequestedAt) > 0
      ? Number(extra.handoffRequestedAt)
      : null,
    autoReturnAt: Number.isFinite(Number(extra.autoReturnAt)) && Number(extra.autoReturnAt) > 0
      ? Number(extra.autoReturnAt)
      : null,
  };
}

async function save(jid, mode, extra = {}) {
  const data = buildRecord(jid, mode, extra);
  const collection = col();
  if (!collection) throw new Error("CONTACT_CONTROLS_STORAGE_UNAVAILABLE");
  await collection.doc(fixId(jid)).set(data, { merge: true });
  return data;
}

async function saveAutomaticHumanHandoff(jid, extra = {}, dependencies = {}) {
  const db = dependencies.db || initFirebase();
  if (!db) throw new Error("CONTACT_CONTROLS_STORAGE_UNAVAILABLE");
  const ref = db.collection(COLLECTION).doc(fixId(jid));
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const current = snapshot.exists ? snapshot.data() : null;
    if (!shouldActivateHumanHandoff(current?.mode || "bot", current)) {
      return { applied: false, record: current };
    }
    const record = buildRecord(jid, "human", {
      ...current, ...extra,
      updatedBy: "bot_handoff", handoffPending: true,
      handoffRequestedAt: handoffEpisodeTimestamp(current, dependencies.now?.() || Date.now()),
    });
    transaction.set(ref, record, { merge: true });
    return { applied: true, record };
  });
}

async function remove(jid) {
  const collection = col();
  if (!collection) throw new Error("CONTACT_CONTROLS_STORAGE_UNAVAILABLE");
  await collection.doc(fixId(jid)).delete();
}

module.exports = { loadAll, save, saveAutomaticHumanHandoff, remove, buildRecord };
