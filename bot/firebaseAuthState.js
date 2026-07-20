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

// Serializa escritas por CHAVE (docId): duas escritas concorrentes para a
// MESMA chave de sessao (ex.: dois eventos do Baileys atualizando a sessao do
// mesmo contato quase ao mesmo tempo) podiam completar fora de ordem por
// causa de latencia de rede -- a escrita mais antiga terminando DEPOIS da
// mais nova e sobrescrevendo o estado atual com um desatualizado. Isso
// corrompe a sessao Signal daquele contato especifico (ele fica sem
// resposta, sem erro visivel). Encadear as escritas por id garante que
// completam na MESMA ordem em que foram emitidas.
const writeQueues = new Map(); // docId -> promise da ultima escrita pendente
function enqueueWrite(docId, fn) {
  const prev = writeQueues.get(docId) || Promise.resolve();
  const next = prev.then(fn, fn);
  writeQueues.set(docId, next);
  next.finally(() => {
    if (writeQueues.get(docId) === next) writeQueues.delete(docId);
  });
  return next;
}

/**
 * @param {string} collectionName Firestore collection holding this session's keys.
 * @returns {Promise<{state: object, saveCreds: Function, clearAll: Function}>}
 */
async function useFirestoreAuthState(collectionName) {
  const db = initFirebase();
  if (!db) throw new Error("Firestore not initialized");
  const col = db.collection(collectionName);

  const writeData = async (id, data) => {
    const value = JSON.stringify(data, BufferJSON.replacer);
    const docId = fixId(id);
    await enqueueWrite(docId, () => col.doc(docId).set({ value }));
  };
  const readData = async (id) => {
    const snap = await col.doc(fixId(id)).get();
    if (!snap.exists) return null;
    const raw = snap.data() && snap.data().value;
    if (typeof raw !== "string") return null;
    return JSON.parse(raw, BufferJSON.reviver);
  };
  const removeData = async (id) => {
    const docId = fixId(id);
    await enqueueWrite(docId, () => col.doc(docId).delete().catch(() => {}));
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

  return { state, saveCreds, clearAll };
}

module.exports = { initFirebase, firebaseEnabled, useFirestoreAuthState };
