const { initFirebase } = require("./firebaseAuthState");

const COLLECTION = "whatsapp_automacoes_controle";
const DOCUMENT = "disparos-globais";
const MIN_GAP_SECONDS = Math.max(60, Math.min(600, Number(process.env.AUTOMATED_SEND_MIN_SECONDS) || 60));
const MAX_GAP_SECONDS = Math.max(MIN_GAP_SECONDS, Math.min(900, Number(process.env.AUTOMATED_SEND_MAX_SECONDS) || 120));

const millis = (value) => {
  if (typeof value?.toMillis === "function") return value.toMillis();
  if (typeof value?.toDate === "function") return value.toDate().getTime();
  const parsed = new Date(value || 0).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
};

const sampleGapMs = (random = Math.random) =>
  (MIN_GAP_SECONDS + Math.floor(random() * (MAX_GAP_SECONDS - MIN_GAP_SECONDS + 1))) * 1000;

// Um unico relogio persistido para campanhas e todos os avisos automaticos.
// Nao espera dentro da requisicao: o worker recebe o prazo e tenta novamente.
async function claimDispatchSlot(kind, options = {}) {
  const db = options.db || initFirebase();
  if (!db) throw new Error("DISPATCH_PACER_UNAVAILABLE");
  const now = options.now ?? Date.now();
  const gap = sampleGapMs(options.random);
  const ref = db.collection(COLLECTION).doc(DOCUMENT);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const nextAt = millis(snapshot.data()?.proximoEnvioEm);
    if (nextAt > now) {
      return { allowed: false, retryAfterMs: nextAt - now };
    }
    transaction.set(ref, {
      proximoEnvioEm: new Date(now + gap),
      ultimoDisparoEm: new Date(now),
      ultimoTipo: String(kind || "automatico").slice(0, 80),
      intervaloSegundos: gap / 1000,
    }, { merge: true });
    return { allowed: true, retryAfterMs: 0 };
  });
}

module.exports = { claimDispatchSlot, sampleGapMs, MIN_GAP_SECONDS, MAX_GAP_SECONDS };
