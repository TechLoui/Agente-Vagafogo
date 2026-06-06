/**
 * Caixa de entrada (estilo Digisac) no Firestore.
 *
 * Colecao "conversas": um documento por contato (jid sanitizado) com metadados
 *   { jid, name, lastMessage, lastMessageAt, lastFrom, status: "bot"|"human",
 *     unread, lastActivityAt, updatedAt }
 * Subcolecao "conversas/{id}/mensagens": cada mensagem
 *   { from: "client"|"bot"|"agent", text, ts }
 *
 * Sem Firebase configurado, tudo vira no-op (o bot segue respondendo normal).
 */

const admin = require("firebase-admin");
const { initFirebase } = require("./firebaseAuthState");

const COLLECTION =
  (process.env.CONVERSATIONS_COLLECTION || "conversas").trim() || "conversas";

const fixId = (id) => String(id).replace(/\//g, "__").replace(/:/g, "-");

function col() {
  const db = initFirebase();
  return db ? db.collection(COLLECTION) : null;
}

async function getConversation(jid) {
  const c = col();
  if (!c) return null;
  try {
    const snap = await c.doc(fixId(jid)).get();
    return snap.exists ? snap.data() : null;
  } catch (e) {
    console.error("[conv] getConversation:", e?.message || e);
    return null;
  }
}

async function setStatus(jid, status, extra = {}) {
  const c = col();
  if (!c) return;
  try {
    await c.doc(fixId(jid)).set(
      { jid, status, updatedAt: Date.now(), ...extra },
      { merge: true }
    );
  } catch (e) {
    console.error("[conv] setStatus:", e?.message || e);
  }
}

async function updateMeta(jid, fields = {}) {
  const c = col();
  if (!c) return;
  try {
    await c.doc(fixId(jid)).set({ jid, ...fields, updatedAt: Date.now() }, { merge: true });
  } catch (e) {
    console.error("[conv] updateMeta:", e?.message || e);
  }
}

async function addAudio(jid, audioId, base64) {
  const c = col();
  if (!c) return;
  try {
    await c.doc(fixId(jid)).collection("audios").doc(fixId(audioId)).set({ data: base64, ts: Date.now() });
  } catch (e) {
    console.error("[conv] addAudio:", e?.message || e);
  }
}

async function addMessage(jid, { from, text, name, mediaType, audioId } = {}) {
  const c = col();
  if (!c) return;
  const now = Date.now();
  const clean = String(text == null ? "" : text);
  try {
    const ref = c.doc(fixId(jid));
    const doc = { from, text: clean, ts: now };
    if (mediaType) doc.mediaType = mediaType;
    if (audioId) doc.audioId = audioId;
    await ref.collection("mensagens").add(doc);
    const meta = {
      jid,
      lastMessage: clean.replace(/\s+/g, " ").slice(0, 200),
      lastMessageAt: now,
      lastFrom: from,
      updatedAt: now,
    };
    if (name) meta.name = name;
    if (from === "client") meta.unread = admin.firestore.FieldValue.increment(1);
    await ref.set(meta, { merge: true });
  } catch (e) {
    console.error("[conv] addMessage:", e?.message || e);
  }
}

module.exports = { getConversation, setStatus, addMessage, updateMeta, addAudio };
