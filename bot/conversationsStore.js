/**
 * Caixa de atendimento temporaria.
 *
 * Mensagens de texto e marcadores de midia ficam no Firestore por no maximo
 * sete dias para sobreviver a redeploys e nao interromper um atendimento
 * humano em andamento. Audio, imagem e outros binarios nunca sao persistidos.
 * Depois do TTL o documento inteiro e removido automaticamente pelo processo.
 */

const { randomUUID } = require("crypto");
const { initFirebase } = require("./firebaseAuthState");

const MAX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = MAX_RETENTION_MS;
const MAX_MESSAGES_PER_SESSION = Math.max(
  20,
  Number(process.env.ACTIVE_SESSION_MAX_MESSAGES || 120)
);
const MAX_MESSAGE_BYTES = 700_000;
const COLLECTION =
  (process.env.CONVERSATIONS_COLLECTION || "crm_agent_conversations").trim() ||
  "crm_agent_conversations";

const fixId = (id) => String(id).replace(/\//g, "__").replace(/:/g, "-");
const retainedMessages = (messages, currentTime = Date.now()) => {
  const fresh = (Array.isArray(messages) ? messages : [])
    .filter((message) => Number(message.ts || 0) > currentTime - SESSION_TTL_MS)
    .slice(-MAX_MESSAGES_PER_SESSION);
  const kept = [];
  let bytes = 0;
  for (let index = fresh.length - 1; index >= 0; index -= 1) {
    const size = Buffer.byteLength(JSON.stringify(fresh[index]), "utf8");
    if (bytes + size > MAX_MESSAGE_BYTES) break;
    kept.push(fresh[index]);
    bytes += size;
  }
  return kept.reverse();
};

function createConversationsStore({ getDb = initFirebase, now = () => Date.now() } = {}) {
const sessions = new Map();
const writeQueues = new Map();
let hydrationPromise = null;
const collection = () => getDb()?.collection(COLLECTION) || null;

function publicMeta(session) {
  const { messages: _messages, expiresAt: _expiresAt, ...meta } = session;
  return { ...meta };
}

function firestorePayload(session) {
  return {
    ...session,
    messages: retainedMessages(session.messages, now()).slice(-MAX_MESSAGES_PER_SESSION),
    expiresAt: new Date((session.lastActivityAt || session.updatedAt || now()) + SESSION_TTL_MS),
  };
}

function enqueue(jid, operation) {
  const previous = writeQueues.get(jid) || Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  writeQueues.set(jid, next);
  return next.finally(() => {
    if (writeQueues.get(jid) === next) writeQueues.delete(jid);
  });
}

async function hydrate() {
  if (hydrationPromise) return hydrationPromise;
  const attempt = (async () => {
    const col = collection();
    if (!col) return false;
    try {
      const snapshot = await col.get();
      const cutoff = now() - SESSION_TTL_MS;
      const expired = [];
      const stale = [];
      for (const doc of snapshot.docs) {
        const data = doc.data() || {};
        const lastActivityAt = Number(data.lastActivityAt || data.updatedAt || 0);
        if (!data.jid || lastActivityAt < cutoff) {
          expired.push(doc.ref.delete());
          continue;
        }
        const session = {
          ...data,
          id: data.id || fixId(data.jid),
          messages: retainedMessages(data.messages).slice(-MAX_MESSAGES_PER_SESSION),
        };
        if (Number(session.lastMessageAt || 0) <= cutoff) session.lastMessage = "";
        sessions.set(data.jid, session);
        if ((Array.isArray(data.messages) && data.messages.length !== session.messages.length)
          || (data.lastMessage && !session.lastMessage)) stale.push(persist(session));
      }
      if (expired.length || stale.length) await Promise.allSettled([...expired, ...stale]);
      console.log(`[conversations] ${sessions.size} sessao(oes) temporaria(s) restaurada(s).`);
      return true;
    } catch (error) {
      console.error("[conversations] Falha ao restaurar sessoes:", error?.message || error);
      throw error;
    }
  })();
  hydrationPromise = attempt;
  try {
    const restored = await attempt;
    if (!restored && hydrationPromise === attempt) hydrationPromise = null;
    return restored;
  } catch (error) {
    // Uma falha de leitura nunca prova que a conversa está vazia. A próxima
    // operação deve repetir a leitura antes de criar/gravar qualquer sessão.
    if (hydrationPromise === attempt) hydrationPromise = null;
    throw error;
  }
}

function ensure(jid) {
  let session = sessions.get(jid);
  if (!session) {
    session = {
      id: fixId(jid),
      jid,
      status: "bot",
      unread: 0,
      messages: [],
      createdAt: now(),
      updatedAt: now(),
      lastActivityAt: now(),
    };
    sessions.set(jid, session);
  }
  return session;
}

async function persist(session, { requireDurable = false } = {}) {
  const col = collection();
  if (!col) return !requireDurable;
  const jid = session.jid;
  const payload = firestorePayload(session);
  return enqueue(jid, async () => {
    try {
      await col.doc(fixId(jid)).set(payload, { merge: false });
      return true;
    } catch (error) {
      console.error("[conversations] Falha ao salvar sessao:", error?.message || error);
      return false;
    }
  });
}

async function purgeExpired() {
  await hydrate();
  const cutoff = now() - SESSION_TTL_MS;
  const col = collection();
  const removals = [];
  for (const [jid, session] of sessions) {
    if ((session.lastActivityAt || session.updatedAt || 0) < cutoff) {
      sessions.delete(jid);
      if (col) {
        removals.push(enqueue(jid, () => col.doc(fixId(jid)).delete().catch((error) => {
          console.error("[conversations] Falha ao expirar sessao:", error?.message || error);
        })));
      }
      continue;
    }
    const fresh = retainedMessages(session.messages);
    if (fresh.length !== session.messages.length || (session.lastMessage && Number(session.lastMessageAt || 0) <= cutoff)) {
      session.messages = fresh;
      if (Number(session.lastMessageAt || 0) <= cutoff) session.lastMessage = "";
      removals.push(persist(session));
    }
  }
  if (removals.length) await Promise.allSettled(removals);
}

async function getConversation(jid) {
  await purgeExpired();
  const session = sessions.get(jid);
  return session ? publicMeta(session) : null;
}

async function setStatus(jid, status, extra = {}) {
  await hydrate();
  const session = ensure(jid);
  session.status = status;
  Object.assign(session, extra, { updatedAt: now() });
  await persist(session);
}

async function updateMeta(jid, fields = {}) {
  await hydrate();
  const session = ensure(jid);
  Object.assign(session, fields, { updatedAt: now() });
  await persist(session);
}

async function addMessage(jid, { from, text, name, incUnread, mediaType, sourceId, sourceTimestamp,
  recordedAt, whatsappMessageId, dispatchKind, contactName, phone, requireDurable = false } = {}) {
  await hydrate();
  const ts = Number(recordedAt) > 0 ? Math.min(now(), Number(recordedAt)) : now();
  if (ts <= now() - SESSION_TTL_MS) return null;
  const session = ensure(jid);
  session.messages = retainedMessages(session.messages, now());
  const existing = sourceId && session.messages.find((message) => message.sourceId === String(sourceId).slice(0, 200));
  if (phone) session.phone = String(phone);
  // Nome de uma chamada autenticada do backend, nunca o pushName de fromMe.
  if (contactName) session.name = String(contactName);
  if (existing) {
    if (whatsappMessageId && !existing.whatsappMessageId) existing.whatsappMessageId = String(whatsappMessageId);
    if (!await persist(session, { requireDurable }) && requireDurable) throw new Error("CHAT_PERSISTENCE_FAILED");
    return existing;
  }
  const clean = String(text == null ? "" : text);
  const message = {
    id: randomUUID(),
    from,
    text: clean,
    ts,
    ...(mediaType ? { mediaType: String(mediaType).slice(0, 40) } : {}),
    ...(sourceId ? { sourceId: String(sourceId).slice(0, 200) } : {}),
    ...(sourceTimestamp ? { sourceTimestamp: Number(sourceTimestamp) } : {}),
    ...(whatsappMessageId ? { whatsappMessageId: String(whatsappMessageId) } : {}),
    ...(dispatchKind ? { dispatchKind: String(dispatchKind).slice(0, 80) } : {}),
  };
  session.messages.push(message);
  session.messages.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
  if (session.messages.length > MAX_MESSAGES_PER_SESSION) {
    session.messages.splice(0, session.messages.length - MAX_MESSAGES_PER_SESSION);
  }
  if (ts >= Number(session.lastMessageAt || 0)) {
    session.lastMessage = clean.replace(/\s+/g, " ").slice(0, 200);
    session.lastMessageAt = ts;
    session.lastFrom = from;
  }
  session.lastActivityAt = Math.max(Number(session.lastActivityAt || 0), ts);
  session.updatedAt = Math.max(Number(session.updatedAt || 0), ts);
  if (from === "client" && ts >= Number(session.lastMessageAt || 0)) {
    session.inactivityStage = 0;
    session.awaitingClientSince = null;
    session.inactivityLastSentAt = null;
    session.suspendedAt = null;
    session.leadClosureReportedAt = null;
  }
  // Somente uma mensagem recebida do cliente pode atualizar a identidade da
  // conversa. Em mensagens fromMe, o pushName e o nome da conta da Fazenda.
  if (name && from === "client") session.name = name;
  if (incUnread) session.unread = Number(session.unread || 0) + 1;
  if (!await persist(session, { requireDurable }) && requireDurable) throw new Error("CHAT_PERSISTENCE_FAILED");
  return message;
}

async function listConversations() {
  await purgeExpired();
  return [...sessions.values()]
    .sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0))
    .map(publicMeta);
}

async function getMessages(jid, after = 0) {
  await purgeExpired();
  const messages = sessions.get(jid)?.messages || [];
  return messages.filter((message) => Number(message.ts || 0) > Number(after));
}

async function hasMessageSource(jid, sourceId) {
  if (!sourceId) return false;
  await purgeExpired();
  const expected = String(sourceId);
  const messages = sessions.get(jid)?.messages || [];
  return messages.some((message) => String(message.sourceId || "") === expected);
}

async function markRead(jid) {
  await hydrate();
  const session = sessions.get(jid);
  if (!session) return false;
  session.unread = 0;
  session.updatedAt = now();
  await persist(session);
  return true;
}

async function remove(jid) {
  await hydrate();
  const existed = sessions.delete(jid);
  const col = collection();
  if (col) {
    await enqueue(jid, () => col.doc(fixId(jid)).delete().catch((error) => {
      console.error("[conversations] Falha ao remover sessao:", error?.message || error);
    }));
  }
  return existed;
}

function messageMergeKey(message) {
  if (message?.sourceId) return `source:${message.sourceId}`;
  return [
    message?.from || "",
    Number(message?.sourceTimestamp || message?.ts || 0),
    String(message?.text || ""),
  ].join("\0");
}

// Consolida aliases do mesmo contato (por exemplo, @lid e @s.whatsapp.net)
// sem perder o historico temporario. O destino e sempre a conversa real que o
// painel ja conhecia; a origem so e removida depois de a gravacao ser aceita.
async function merge(sourceJid, targetJid) {
  await hydrate();
  if (!sourceJid || !targetJid || sourceJid === targetJid) return false;
  const source = sessions.get(sourceJid);
  if (!source) return false;
  const target = ensure(targetJid);
  const messages = retainedMessages([...(target.messages || []), ...(source.messages || [])])
    .sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
  const unique = [];
  const seen = new Set();
  for (const message of messages) {
    const key = messageMergeKey(message);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(message);
  }
  target.messages = unique.slice(-MAX_MESSAGES_PER_SESSION);
  const last = target.messages[target.messages.length - 1];
  target.createdAt = Math.min(
    Number(target.createdAt || Number.MAX_SAFE_INTEGER),
    Number(source.createdAt || Number.MAX_SAFE_INTEGER),
  );
  target.updatedAt = Math.max(Number(target.updatedAt || 0), Number(source.updatedAt || 0), now());
  target.lastActivityAt = Math.max(Number(target.lastActivityAt || 0), Number(source.lastActivityAt || 0));
  target.unread = Math.max(Number(target.unread || 0), Number(source.unread || 0));
  if (!target.phone && source.phone) target.phone = source.phone;
  if (!target.name && source.name) target.name = source.name;
  if (last) {
    target.lastMessage = String(last.text || "").replace(/\s+/g, " ").slice(0, 200);
    target.lastMessageAt = Number(last.ts || target.lastMessageAt || 0);
    target.lastFrom = last.from;
  }
  const saved = await persist(target);
  if (!saved) return false;
  sessions.delete(sourceJid);
  const col = collection();
  if (col) {
    await enqueue(sourceJid, () => col.doc(fixId(sourceJid)).delete().catch((error) => {
      console.error("[conversations] Falha ao remover alias consolidado:", error?.message || error);
    }));
  }
  return true;
}

return {
  retainedMessages,
  SESSION_TTL_MS,
  hydrate,
  getConversation,
  setStatus,
  addMessage,
  updateMeta,
  listConversations,
  getMessages,
  hasMessageSource,
  markRead,
  remove,
  merge,
  purgeExpired,
};
}

module.exports = { ...createConversationsStore(), createConversationsStore };
