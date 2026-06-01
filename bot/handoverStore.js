/**
 * Persiste o estado de "atendimento humano" (handover) por contato no Firestore,
 * para que uma conversa assumida por um atendente continue pausada mesmo apos um
 * redeploy do bot. Sem Firebase configurado, tudo funciona apenas em memoria.
 *
 * Cada documento representa um contato PAUSADO:
 *   { jid: "<remoteJid>", paused: true, lastActivityAt: <ms epoch> }
 * Ao reativar o bot, o documento e removido.
 */

const { initFirebase } = require("./firebaseAuthState");

const COLLECTION =
  (process.env.HANDOVER_COLLECTION || "atom_handover").trim() || "atom_handover";

// Firestore nao aceita "/" em document ids.
const fixId = (id) => String(id).replace(/\//g, "__").replace(/:/g, "-");

function col() {
  const db = initFirebase();
  if (!db) return null;
  return db.collection(COLLECTION);
}

async function loadAll() {
  const c = col();
  if (!c) return [];
  try {
    const snap = await c.get();
    return snap.docs.map((d) => d.data()).filter((d) => d && d.jid);
  } catch (e) {
    console.error("[handover] loadAll falhou:", e?.message || e);
    return [];
  }
}

async function save(jid, data) {
  const c = col();
  if (!c) return;
  try {
    await c.doc(fixId(jid)).set({
      jid,
      paused: !!data.paused,
      lastActivityAt: data.lastActivityAt || 0,
    });
  } catch (e) {
    console.error("[handover] save falhou:", e?.message || e);
  }
}

async function remove(jid) {
  const c = col();
  if (!c) return;
  try {
    await c.doc(fixId(jid)).delete();
  } catch (e) {
    console.error("[handover] remove falhou:", e?.message || e);
  }
}

module.exports = { loadAll, save, remove };
