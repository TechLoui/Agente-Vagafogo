/**
 * Sessoes ativas do atendimento, exclusivamente em memoria.
 *
 * Nenhuma mensagem, transcricao ou audio e gravado no Firestore. O conteudo
 * existe apenas enquanto a conversa esta ativa para permitir contexto da IA e
 * atendimento humano. Depois do TTL, ou ao finalizar, tudo e descartado.
 */

const { randomUUID } = require("crypto");

const SESSION_TTL_MS = Math.max(
  15 * 60 * 1000,
  Number(process.env.ACTIVE_SESSION_TTL_SECONDS || 12 * 60 * 60) * 1000
);
const MAX_MESSAGES_PER_SESSION = Math.max(
  20,
  Number(process.env.ACTIVE_SESSION_MAX_MESSAGES || 120)
);

const sessions = new Map();

const now = () => Date.now();

function ensure(jid) {
  let session = sessions.get(jid);
  if (!session) {
    session = {
      id: String(jid).replace(/\//g, "__").replace(/:/g, "-"),
      jid,
      status: "bot",
      unread: 0,
      messages: [],
      audios: new Map(),
      createdAt: now(),
      updatedAt: now(),
      lastActivityAt: now(),
    };
    sessions.set(jid, session);
  }
  return session;
}

function publicMeta(session) {
  const { messages: _messages, audios: _audios, ...meta } = session;
  return { ...meta };
}

function purgeExpired() {
  const cutoff = now() - SESSION_TTL_MS;
  for (const [jid, session] of sessions) {
    if ((session.lastActivityAt || session.updatedAt || 0) < cutoff) sessions.delete(jid);
  }
}

async function getConversation(jid) {
  purgeExpired();
  const session = sessions.get(jid);
  return session ? publicMeta(session) : null;
}

async function setStatus(jid, status, extra = {}) {
  const session = ensure(jid);
  session.status = status;
  Object.assign(session, extra, { updatedAt: now() });
}

async function updateMeta(jid, fields = {}) {
  const session = ensure(jid);
  Object.assign(session, fields, { updatedAt: now() });
}

async function addAudio(jid, audioId, base64) {
  const session = ensure(jid);
  session.audios.set(String(audioId), String(base64));
  session.updatedAt = now();
}

async function getAudio(jid, audioId) {
  purgeExpired();
  return sessions.get(jid)?.audios.get(String(audioId)) || null;
}

async function addMessage(jid, { from, text, name, mediaType, audioId, incUnread } = {}) {
  const session = ensure(jid);
  const ts = now();
  const clean = String(text == null ? "" : text);
  const message = {
    id: randomUUID(),
    from,
    text: clean,
    ts,
    ...(mediaType ? { mediaType } : {}),
    ...(audioId ? { audioId } : {}),
  };
  session.messages.push(message);
  if (session.messages.length > MAX_MESSAGES_PER_SESSION) {
    const removed = session.messages.splice(0, session.messages.length - MAX_MESSAGES_PER_SESSION);
    for (const item of removed) {
      if (item.audioId) session.audios.delete(String(item.audioId));
    }
  }
  session.lastMessage = clean.replace(/\s+/g, " ").slice(0, 200);
  session.lastMessageAt = ts;
  session.lastFrom = from;
  session.lastActivityAt = ts;
  session.updatedAt = ts;
  if (name) session.name = name;
  if (incUnread) session.unread = Number(session.unread || 0) + 1;
  return message;
}

function listConversations() {
  purgeExpired();
  return [...sessions.values()]
    .sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0))
    .map(publicMeta);
}

function getMessages(jid, after = 0) {
  purgeExpired();
  const messages = sessions.get(jid)?.messages || [];
  return messages.filter((message) => Number(message.ts || 0) > Number(after || 0));
}

async function markRead(jid) {
  const session = sessions.get(jid);
  if (!session) return false;
  session.unread = 0;
  session.updatedAt = now();
  return true;
}

async function remove(jid) {
  return sessions.delete(jid);
}

module.exports = {
  getConversation,
  setStatus,
  addMessage,
  updateMeta,
  addAudio,
  getAudio,
  listConversations,
  getMessages,
  markRead,
  remove,
  purgeExpired,
};
