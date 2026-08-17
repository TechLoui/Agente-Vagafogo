/**
 * Firestore-backed auth state for Baileys (WhatsApp Web).
 *
 * Mirrors `useMultiFileAuthState`, but stores credentials/keys in Firestore so
 * the connected session survives container redeploys — the client does NOT need
 * to scan the QR code again after every deploy.
 *
 * Credentials (same convention as the backend):
 *   FIREBASE_SERVICE_ACCOUNT        Service account JSON (raw JSON, base64, or a file path)
 *   GOOGLE_APPLICATION_CREDENTIALS  Path to a service account JSON (alternative)
 *   FIREBASE_PROJECT_ID             (optional) explicit project id
 *
 * If nothing is configured, the caller falls back to the local-disk auth state.
 */

const fs = require("fs");
const admin = require("firebase-admin");
const { initAuthCreds, BufferJSON, proto } = require("@whiskeysockets/baileys");

let _db = null;
let _initAttempted = false;

function stripQuotes(value) {
  if (typeof value !== "string") return "";
  let v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  return v.trim();
}

function loadServiceAccount() {
  const raw = stripQuotes(process.env.FIREBASE_SERVICE_ACCOUNT || "");
  if (raw) {
    if (raw.startsWith("{")) return JSON.parse(raw);
    try {
      if (fs.existsSync(raw)) return JSON.parse(fs.readFileSync(raw, "utf-8"));
    } catch {
      /* not a file path */
    }
    // base64 tolerante (remove espacos/quebras e corrige padding)
    let b64 = raw.replace(/\s+/g, "");
    while (b64.length % 4 !== 0) b64 += "=";
    return JSON.parse(Buffer.from(b64, "base64").toString("utf-8"));
  }

  // Sem o blob: monta a credencial a partir de variaveis separadas.
  const projectId = stripQuotes(process.env.FIREBASE_PROJECT_ID || "");
  const clientEmail = stripQuotes(process.env.FIREBASE_CLIENT_EMAIL || "");
  let privateKey = process.env.FIREBASE_PRIVATE_KEY || "";
  if (projectId && clientEmail && privateKey) {
    privateKey = stripQuotes(privateKey).replace(/\\n/g, "\n");
    return {
      type: "service_account",
      project_id: projectId,
      private_key: privateKey,
      client_email: clientEmail,
      token_uri: "https://oauth2.googleapis.com/token",
    };
  }
  return null;
}

function initFirebase() {
  if (_initAttempted) return _db;
  _initAttempted = true;
  try {
    const projectId = stripQuotes(process.env.FIREBASE_PROJECT_ID || "") || undefined;
    const sa = loadServiceAccount();

    let app;
    if (admin.apps.length) {
      app = admin.app();
    } else if (sa) {
      app = admin.initializeApp({ credential: admin.credential.cert(sa), projectId });
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      app = admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId });
    } else {
      console.log("[firebase] No credentials configured; using local disk fallback.");
      return null;
    }

    _db = admin.firestore(app);
    console.log("[firebase] Firestore connected.");
  } catch (e) {
    console.error("[firebase] init failed:", e?.message || e, "- using local disk fallback.");
    _db = null;
  }
  return _db;
}

function firebaseEnabled() {
  return initFirebase() !== null;
}

// Firestore document ids cannot contain "/".
const fixId = (id) => String(id).replace(/\//g, "__").replace(/:/g, "-");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// UMA escrita perdida aqui = sessao Signal corrompida PARA SEMPRE naquele
// contato. O libsignal avanca o ratchet ao decifrar e SO DEPOIS manda salvar;
// se o salvamento estourar excecao, o estado novo se perde enquanto o remetente
// ja avancou -- e toda mensagem seguinte daquele contato falha com "Bad MAC",
// em loop, sem se recuperar sozinho. Entao: tenta varias vezes e, no pior caso,
// registra o erro em vez de propagar a excecao para o libsignal.
const WRITE_ATTEMPTS = 5;
async function persist(run, label) {
  let delay = 250;
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    try {
      await run();
      if (attempt > 1) console.warn(`[firebase] escrita OK na tentativa ${attempt} (${label}).`);
      return true;
    } catch (e) {
      const msg = (e && e.message) || String(e);
      if (attempt === WRITE_ATTEMPTS) {
        console.error(`[firebase] ESCRITA PERDIDA apos ${attempt} tentativas (${label}):`, msg);
        return false;
      }
      await sleep(delay);
      delay = Math.min(delay * 3, 8000);
    }
  }
  return false;
}

// Serializa escritas por CHAVE (docId): duas escritas concorrentes para a
// MESMA chave de sessao (ex.: dois eventos do Baileys atualizando a sessao do
// mesmo contato quase ao mesmo tempo) podiam completar fora de ordem por
// causa de latencia de rede -- a escrita mais antiga terminando DEPOIS da
// mais nova e sobrescrevendo o estado atual com um desatualizado. Isso
// corrompe a sessao Signal daquele contato especifico (ele fica sem
// resposta, sem erro visivel). Encadear as escritas por id garante que
// completam na MESMA ordem em que foram emitidas.
const writeQueues = new Map(); // docId -> promise da ultima escrita pendente
function enqueueWrite(docId, run, label) {
  const prev = writeQueues.get(docId) || Promise.resolve();
  // persist() nunca rejeita -> a corrente nunca fica com promise rejeitada
  // solta (antes, o .finally() orfao virava UnhandledRejection a cada falha).
  const next = prev.then(() => persist(run, label));
  writeQueues.set(docId, next);
  next.then(() => {
    if (writeQueues.get(docId) === next) writeQueues.delete(docId);
  });
  return next;
}

/**
 * @param {string} collectionName Firestore collection holding this session's keys.
 * @returns {Promise<{state, saveCreds, clearAll, clearSessions, listSessionIds, revoke}>}
 */
async function useFirestoreAuthState(collectionName) {
  const db = initFirebase();
  if (!db) throw new Error("Firestore not initialized");
  const col = db.collection(collectionName);

  // Quando um socket antigo e substituido (reconexao/redeploy), ele ainda pode
  // ter jobs de decrypt em voo que tentam gravar sessao. Essas escritas sao
  // ESTADO VELHO e sobrescreviam o estado do socket novo -> "Bad MAC". Depois
  // de revoke() este state vira somente-leitura.
  let revoked = false;

  const writeData = async (id, data) => {
    if (revoked) return;
    const value = JSON.stringify(data, BufferJSON.replacer);
    const docId = fixId(id);
    await enqueueWrite(docId, () => col.doc(docId).set({ value }), `set ${docId}`);
  };
  const readData = async (id) => {
    const snap = await col.doc(fixId(id)).get();
    if (!snap.exists) return null;
    const raw = snap.data() && snap.data().value;
    if (typeof raw !== "string") return null;
    return JSON.parse(raw, BufferJSON.reviver);
  };
  const removeData = async (id) => {
    if (revoked) return;
    const docId = fixId(id);
    await enqueueWrite(docId, () => col.doc(docId).delete(), `delete ${docId}`);
  };

  const creds = (await readData("creds")) || initAuthCreds();

  const state = {
    creds,
    keys: {
      get: async (type, ids) => {
        const data = {};
        await Promise.all(
          ids.map(async (id) => {
            let value = await readData(`${type}-${id}`);
            if (type === "app-state-sync-key" && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          })
        );
        return data;
      },
      set: async (data) => {
        const tasks = [];
        for (const category of Object.keys(data)) {
          for (const id of Object.keys(data[category])) {
            const value = data[category][id];
            const docId = `${category}-${id}`;
            tasks.push(value ? writeData(docId, value) : removeData(docId));
          }
        }
        await Promise.all(tasks);
      },
    },
  };

  const saveCreds = () => writeData("creds", state.creds);

  const deleteRefs = async (refs) => {
    for (let i = 0; i < refs.length; i += 400) {
      const batch = db.batch();
      refs.slice(i, i + 400).forEach((r) => batch.delete(r));
      await batch.commit();
    }
    return refs.length;
  };

  // Delete every stored key/cred for this session (used on logout/reset).
  const clearAll = async () => {
    while (true) {
      const snap = await col.limit(400).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      if (snap.size < 400) break;
    }
  };

  // Ids das sessoes Signal guardadas (sem o prefixo "session-"). Com `user`,
  // filtra so as daquele contato -- um contato tem uma sessao POR APARELHO
  // ("<user>.0", "<user>.1", ...), e todas precisam cair juntas.
  const listSessionIds = async (user) => {
    const prefix = user ? fixId(`session-${user}.`) : "session-";
    const refs = await col.listDocuments();
    return refs.filter((r) => r.id.startsWith(prefix)).map((r) => r.id.slice("session-".length));
  };

  // Apaga SO as sessoes Signal, preservando `creds` -- o par continua valido e
  // o cliente NAO precisa reescanear o QR. As sessoes sao renegociadas sozinhas
  // na proxima mensagem de cada contato.
  const clearSessions = async (user) => {
    const prefix = user ? fixId(`session-${user}.`) : "session-";
    const refs = (await col.listDocuments()).filter((r) => r.id.startsWith(prefix));
    return deleteRefs(refs);
  };

  const revoke = () => {
    revoked = true;
  };

  return { state, saveCreds, clearAll, clearSessions, listSessionIds, revoke };
}

module.exports = { initFirebase, firebaseEnabled, useFirestoreAuthState };
