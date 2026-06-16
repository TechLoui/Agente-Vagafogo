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

// Guarda o audio em pedaços (cada doc do Firestore tem teto de 1MB), para
// suportar audios grandes. Doc "meta" guarda a contagem; os pedaços vao na
// subcolecao "chunks".
const AUDIO_CHUNK = 900000; // chars de base64 por documento (~900KB)
async function addAudio(jid, audioId, base64) {
  const c = col();
  if (!c) return;
  try {
    const ref = c.doc(fixId(jid)).collection("audios").doc(fixId(audioId));
    const total = Math.max(1, Math.ceil(base64.length / AUDIO_CHUNK));
    const writes = [];
    for (let i = 0; i < total; i++) {
      const part = base64.slice(i * AUDIO_CHUNK, (i + 1) * AUDIO_CHUNK);
      writes.push(ref.collection("chunks").doc(String(i)).set({ data: part }));
    }
    await Promise.all(writes);
    await ref.set({ count: total, ts: Date.now() });
  } catch (e) {
    console.error("[conv] addAudio:", e?.message || e);
  }
}

async function addMessage(jid, { from, text, name, mediaType, audioId, incUnread } = {}) {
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
    // Bolinha de notificacao so quando a conversa precisa de humano.
    if (incUnread) meta.unread = admin.firestore.FieldValue.increment(1);
    await ref.set(meta, { merge: true });
  } catch (e) {
    console.error("[conv] addMessage:", e?.message || e);
  }
}

module.exports = { getConversation, setStatus, addMessage, updateMeta, addAudio };
