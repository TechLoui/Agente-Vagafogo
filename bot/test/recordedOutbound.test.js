const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createConversationsStore, SESSION_TTL_MS } = require("../conversationsStore");
const { createOutboundIdempotencyStore } = require("../outboundIdempotencyStore");
const { createRecordedOutbound } = require("../recordedOutbound");

const jid = "5562999999999@s.whatsapp.net";
const phone = "5562999999999";
const quiet = { error() {} };

function fakeDatabase() {
  const collections = new Map();
  let failedChatWrites = 0;
  let failedChatReads = 0;
  const copy = (value) => value == null ? value : structuredClone(value);
  const db = {
    failChatWrites(count) { failedChatWrites = count; },
    failChatReads(count) { failedChatReads = count; },
    collection(name) {
      if (!collections.has(name)) collections.set(name, new Map());
      const rows = collections.get(name);
      const doc = (id) => ({
        id,
        async set(value, options) {
          if (name === "crm_agent_conversations" && failedChatWrites-- > 0) throw new Error("SIMULATED_CHAT_WRITE_FAILURE");
          rows.set(id, copy(options?.merge ? { ...rows.get(id), ...value } : value));
        },
        async delete() { rows.delete(id); },
        async get() { return { exists: rows.has(id), data: () => copy(rows.get(id)), ref: doc(id) }; },
      });
      const query = (filters = [], max = Infinity) => ({
        where(field, _operator, value) { return query([...filters, [field, value]], max); },
        limit(value) { return query(filters, value); },
        async get() {
          if (name === "crm_agent_conversations" && failedChatReads-- > 0) throw new Error("SIMULATED_CHAT_READ_FAILURE");
          return { docs: [...rows].filter(([, value]) => filters.every(([field, expected]) => value[field] === expected))
            .slice(0, max).map(([id, data]) => ({ id, ref: doc(id), exists: true, data: () => copy(data) })) };
        },
        doc,
      });
      return query();
    },
    async runTransaction(action) {
      const writes = [];
      const result = await action({ get: (ref) => ref.get(), set: (ref, data, options) => writes.push(() => ref.set(data, options)) });
      for (const write of writes) await write();
      return result;
    },
  };
  return db;
}

function setup({ db = fakeDatabase(), initialTime = Date.now(), textResult } = {}) {
  let currentTime = initialTime;
  const clock = () => currentTime;
  const conversations = createConversationsStore({ getDb: () => db, now: clock });
  const idempotency = createOutboundIdempotencyStore({ getDb: () => db, now: clock });
  const sends = [];
  const sender = createRecordedOutbound({ conversations, idempotency, now: clock, logger: quiet,
    normalizeIdentity: (value) => String(value || "").replace(/\D/g, ""),
    async sendText(target, text) {
      sends.push({ target, text });
      return textResult ? textResult(sends.length) : { ok: true, messageId: `WA${sends.length}` };
    },
    async sendImage(target, media, text) {
      sends.push({ target, text, media });
      return { ok: true, messageId: `WA${sends.length}` };
    },
  });
  return { db, conversations, idempotency, sends, sender, setTime: (value) => { currentTime = value; } };
}

test("disparo sem conversa anterior cria Chat durável com identidade e ID real do WhatsApp", async () => {
  const { db, sender, sends, conversations } = setup();
  const result = await sender.send(jid, "Aviso da reserva", "bot", "notice-1", [], phone,
    { contactName: "Maria", dispatchKind: "remarcacao" });
  assert.equal(result.ok, true);
  assert.equal(sends.length, 1);
  const restarted = createConversationsStore({ getDb: () => db });
  const messages = await restarted.getMessages(jid);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].from, "bot");
  assert.equal(messages[0].sourceId, "notice-1");
  assert.equal(messages[0].whatsappMessageId, "WA1");
  assert.equal(messages[0].dispatchKind, "remarcacao");
  assert.equal((await restarted.getConversation(jid)).phone, phone);
  assert.equal((await conversations.getConversation(jid)).name, "Maria");
});

test("registro do disparo preserva atendimento humano e não cria não lidas", async () => {
  const { sender, conversations } = setup();
  await conversations.setStatus(jid, "human", { handoffPending: false, unread: 3 });
  await sender.send(jid, "Resultado aprovado", "bot", "notice-1", [], phone);
  const conversation = await conversations.getConversation(jid);
  assert.equal(conversation.status, "human");
  assert.equal(conversation.handoffPending, false);
  assert.equal(conversation.unread, 3);
});

test("falha ao gravar Chat não reconhece conclusão e retry não repete envio", async () => {
  const { db, sender, idempotency, sends, conversations } = setup();
  db.failChatWrites(1);
  const first = await sender.send(jid, "Sua alteração", "bot", "notice-1", [], phone);
  assert.equal(first.ok, false);
  assert.equal(first.error, "CHAT_RECORDING_PENDING");
  assert.equal(first.retryable, true);
  const status = await idempotency.outboundStatus("notice-1");
  assert.deepEqual(Object.keys(status).sort(), ["jid", "messageId", "sentAt", "status"]);
  assert.equal(status.status, "sent");
  assert.equal(status.messageId, "WA1");
  assert.equal(status.jid, jid);
  const repeated = await sender.send(jid, "Sua alteração", "bot", "notice-1", [], phone);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.messageId, "WA1");
  assert.equal(sends.length, 1);
  assert.equal((await conversations.getMessages(jid)).length, 1);
  const restarted = createConversationsStore({ getDb: () => db });
  assert.equal((await restarted.getMessages(jid)).length, 1);
});

test("reinício recupera recibo enviado sem Chat, com texto e horário originais e sem WhatsApp", async () => {
  const originalTime = Date.now() - 10_000;
  const first = setup({ initialTime: originalTime });
  first.db.failChatWrites(1);
  await first.sender.send(jid, "Aviso ao Uirá", "bot", "owner-notice", [], phone, { contactName: "Uirá" });
  const restarted = setup({ db: first.db });
  assert.equal(await restarted.sender.recoverPending(), 1);
  assert.equal(await restarted.sender.recoverPending(), 0);
  const messages = await restarted.conversations.getMessages(jid);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, "Aviso ao Uirá");
  assert.equal(messages[0].ts, originalTime);
  assert.equal(messages[0].whatsappMessageId, "WA1");
  assert.equal(restarted.sends.length, 0);
  assert.equal((await restarted.idempotency.pendingConversationRecords()).length, 0);
});

test("retry de recibo enviado repara histórico perdido e devolve ID original", async () => {
  const original = setup();
  await original.sender.send(jid, "Retome sua reserva", "bot", "followup-1", [], phone);
  await original.conversations.remove(jid);
  const restarted = setup({ db: original.db });
  const result = await restarted.sender.send(jid, "Retome sua reserva", "bot", "followup-1", [], phone);
  assert.equal(result.duplicate, true);
  assert.equal(result.messageId, "WA1");
  assert.equal(restarted.sends.length, 0);
  assert.equal((await restarted.conversations.getMessages(jid)).length, 1);
});

test("requisições concorrentes iguais ou com mesmo texto geram um envio e uma mensagem", async () => {
  const { sender, sends, conversations, idempotency } = setup();
  const results = await Promise.all([
    sender.send(jid, "Contato da equipe", "bot", "handoff-1", [], phone),
    sender.send(jid, "Contato da equipe", "bot", "handoff-1", [], phone),
    sender.send(jid, "Contato da equipe", "bot", "handoff-2", [], phone),
  ]);
  assert.ok(results.every((item) => item.ok));
  assert.equal(sends.length, 1);
  assert.equal((await conversations.getMessages(jid)).length, 1);
  assert.ok(results.every((item) => item.messageId === "WA1"));
  assert.equal((await idempotency.outboundStatus("handoff-2")).status, "sent");
  assert.equal((await idempotency.outboundStatus("handoff-2")).messageId, "WA1");
});

test("alias conhecido reutiliza registro original sem mensagem duplicada", async () => {
  const { sender, sends, conversations } = setup();
  const lid = "12345678901234@lid";
  await sender.send(lid, "Atendimento", "bot", "same-request", [], phone);
  const repeated = await sender.send(jid, "Atendimento", "bot", "same-request", [lid], phone);
  assert.equal(repeated.duplicate, true);
  assert.equal(sends.length, 1);
  assert.equal((await conversations.getMessages(lid)).length, 1);
  assert.equal((await conversations.getMessages(jid)).length, 0);
});

test("envio recusado não aparece como enviado no Chat e pode ser tentado novamente", async () => {
  const { sender, sends, conversations, idempotency } = setup({
    textResult: (attempt) => attempt === 1 ? { ok: false, error: "CONTACT_BLOCKED" } : { ok: true, messageId: "WA2" },
  });
  assert.equal((await sender.send(jid, "Aviso", "bot", "notice", [], phone)).error, "CONTACT_BLOCKED");
  assert.equal((await idempotency.outboundStatus("notice")).status, "failed");
  assert.equal((await conversations.getMessages(jid)).length, 0);
  assert.equal((await sender.send(jid, "Aviso", "bot", "notice", [], phone)).ok, true);
  assert.equal(sends.length, 2);
  assert.equal((await conversations.getMessages(jid)).length, 1);
});

test("campanhas com imagens registram marcador e legenda sem binários e distinguem imagens", async () => {
  const { sender, sends, conversations } = setup();
  for (const dataUrl of ["data:image/png;base64,AAAA", "data:image/png;base64,BBBB"]) {
    await sender.send(jid, "Conheça a Fazenda", "bot", "", [], phone, { media: { dataUrl }, dispatchKind: "campanha" });
  }
  const messages = await conversations.getMessages(jid);
  assert.equal(sends.length, 2);
  assert.equal(messages.length, 2);
  assert.ok(messages.every((message) => message.mediaType === "image"));
  assert.equal(JSON.stringify(messages).includes("base64"), false);
});

test("recuperação antiga mantém última mensagem e atividade mais recentes do cliente", async () => {
  const originalTime = Date.now() - 60_000;
  const original = setup({ initialTime: originalTime });
  original.db.failChatWrites(1);
  await original.sender.send(jid, "Aviso anterior", "bot", "notice", [], phone);
  const restarted = setup({ db: original.db });
  await restarted.conversations.addMessage(jid, { from: "client", text: "Já recebi", sourceId: "client-1", incUnread: true });
  await restarted.sender.recoverPending();
  const conversation = await restarted.conversations.getConversation(jid);
  assert.equal(conversation.lastMessage, "Já recebi");
  assert.equal(conversation.lastFrom, "client");
  assert.equal(conversation.unread, 1);
  assert.deepEqual((await restarted.conversations.getMessages(jid)).map((message) => message.text), ["Aviso anterior", "Já recebi"]);
});

test("recuperação respeita limite de sete dias e não revive conversa expirada", async () => {
  const original = setup();
  original.db.failChatWrites(1);
  await original.sender.send(jid, "Aviso antigo", "bot", "notice", [], phone);
  const restarted = setup({ db: original.db, initialTime: Date.now() + SESSION_TTL_MS + 1_000 });
  await restarted.sender.recoverPending();
  assert.equal((await restarted.conversations.listConversations()).length, 0);
  assert.equal((await restarted.idempotency.pendingConversationRecords()).length, 0);
  assert.equal(restarted.sends.length, 0);
});

test("sem recibos duráveis disponíveis não envia nem confirma envio", async () => {
  const { sender, sends } = setup({ db: null });
  const result = await sender.send(jid, "Aviso", "bot", "notice", [], phone);
  assert.equal(result.ok, false);
  assert.equal(result.error, "OUTBOUND_RECEIPTS_UNAVAILABLE");
  assert.equal(sends.length, 0);
});

test("consulta de recibo inexistente não expõe conteúdo ou identidade", async () => {
  const { idempotency } = setup();
  assert.deepEqual(await idempotency.outboundStatus("missing"), { status: "notfound", messageId: null, jid: null, sentAt: null });
});

test("recibo em envio impede repetição e consulta informa sending sem conteúdo", async () => {
  const { sender, idempotency, sends } = setup();
  await idempotency.claimOutbound({ requestId: "in-progress", identity: phone, text: "Aviso" });
  const result = await sender.send(jid, "Aviso", "bot", "in-progress", [], phone);
  assert.equal(result.ok, false);
  assert.equal(result.error, "IDEMPOTENT_SEND_IN_PROGRESS");
  assert.equal((await idempotency.outboundStatus("in-progress")).status, "sending");
  assert.equal(sends.length, 0);
});

test("confirmação atrasada não apaga recuperação de um episódio semântico novo", async () => {
  const { idempotency, setTime } = setup();
  const time = Date.now();
  const input = { identity: phone, text: "Mesmo aviso" };
  const old = await idempotency.claimOutbound(input);
  await idempotency.finishOutbound(old, { ok: true, messageId: "OLD" }, { jid, text: input.text, recordedAt: time });
  setTime(time + idempotency.SEMANTIC_WINDOW_MS + 1_000);
  const next = await idempotency.claimOutbound(input);
  await idempotency.finishOutbound(next, { ok: true, messageId: "NEW" }, { jid, text: input.text, recordedAt: time + idempotency.SEMANTIC_WINDOW_MS + 1_000 });
  await idempotency.markConversationRecorded(old);
  const pending = await idempotency.pendingConversationRecords();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].receipt.messageId, "NEW");
});

test("restauração legada usa recibo e prova do main sem possibilidade de enviar WhatsApp", async () => {
  const { db, sender, idempotency, sends, conversations } = setup();
  const requestId = "rescheduling-owner:fixture";
  const text = "Autorizar remarcação — PR12345678";
  const sentAt = Date.now() - 60_000;
  const key = idempotency.claimIdentity({ requestId, identity: phone, text });
  await db.collection("crm_agent_outbound_idempotency").doc(key.id).set({
    status: "sent", token: "legacy", requestId, identity: phone,
    textHash: key.textHash, updatedAt: new Date(sentAt + 1_000),
  });
  const input = { jid, phone, text, requestId, messageId: "ORIGINAL_WA_ID", sentAt,
    contactName: "Uirá", dispatchKind: "remarcacao" };
  assert.equal((await sender.restoreHistory(input)).ok, true);
  assert.equal((await sender.restoreHistory(input)).ok, true);
  const messages = await conversations.getMessages(jid);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].whatsappMessageId, "ORIGINAL_WA_ID");
  assert.equal(messages[0].ts, sentAt);
  assert.equal((await idempotency.outboundStatus(requestId)).messageId, "ORIGINAL_WA_ID");
  assert.equal(sends.length, 0);
});

test("restauração não cria fatos enviados sem recibo e rejeita texto ou ID divergentes", async () => {
  const { sender, sends, conversations } = setup();
  const original = { jid, phone, text: "Aviso original", requestId: "restore", messageId: "WA1", sentAt: Date.now() };
  await assert.rejects(sender.restoreHistory(original), /OUTBOUND_RECEIPT_NOT_SENT/);
  await sender.send(jid, original.text, "bot", original.requestId, [], phone);
  await conversations.remove(jid);
  await assert.rejects(sender.restoreHistory({ ...original, text: "Texto alterado" }), /OUTBOUND_RECEIPT_TEXT_MISMATCH/);
  await assert.rejects(sender.restoreHistory({ ...original, messageId: "ID_DIFERENTE" }), /OUTBOUND_RECEIPT_MESSAGE_MISMATCH/);
  assert.equal((await conversations.getMessages(jid)).length, 0);
  assert.equal(sends.length, 1);
});

test("falha no recibo após envio mantém Chat e retry posterior completa sem reenviar", async () => {
  const { sender, idempotency, conversations, sends, setTime } = setup();
  const finish = idempotency.finishOutbound;
  let fail = true;
  idempotency.finishOutbound = async (...args) => {
    if (fail) { fail = false; throw new Error("SIMULATED_RECEIPT_FAILURE"); }
    return finish(...args);
  };
  const first = await sender.send(jid, "Aviso confirmado", "bot", "receipt-error", [], phone);
  assert.equal(first.error, "OUTBOUND_RECEIPT_PENDING");
  assert.equal((await conversations.getMessages(jid)).length, 1);
  setTime(Date.now() + 300_000);
  const repeated = await sender.send(jid, "Aviso confirmado", "bot", "receipt-error", [], phone);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.messageId, "WA1");
  assert.equal((await idempotency.outboundStatus("receipt-error")).status, "sent");
  assert.equal(sends.length, 1);
  assert.equal((await conversations.getMessages(jid)).length, 1);
});

test("mesma chave com texto diferente não associa histórico falso a um envio anterior", async () => {
  const { sender, conversations, sends } = setup();
  await sender.send(jid, "Aviso original", "bot", "same-key", [], phone);
  await conversations.remove(jid);
  const result = await sender.send(jid, "Aviso alterado", "bot", "same-key", [], phone);
  assert.equal(result.ok, false);
  assert.equal(result.error, "IDEMPOTENCY_PAYLOAD_MISMATCH");
  assert.equal(result.retryable, false);
  assert.equal((await conversations.getMessages(jid)).length, 0);
  assert.equal(sends.length, 1);
});

test("falha inicial ao ler conversas impede envio e sobrescrita, e nova tentativa restaura o histórico", async () => {
  const original = setup();
  await original.conversations.addMessage(jid, { from: "client", text: "Histórico original", sourceId: "old-client", incUnread: true });
  await original.conversations.setStatus(jid, "human", { handoffPending: false, unread: 4 });
  const ref = original.db.collection("crm_agent_conversations").doc(jid);
  const before = (await ref.get()).data();
  const restarted = setup({ db: original.db });
  original.db.failChatReads(1);
  const failed = await restarted.sender.send(jid, "Resultado da reserva", "bot", "result-after-restart", [], phone);
  assert.equal(failed.ok, false);
  assert.equal(failed.retryable, true);
  assert.equal(restarted.sends.length, 0);
  assert.deepEqual((await ref.get()).data(), before);
  const repeated = await restarted.sender.send(jid, "Resultado da reserva", "bot", "result-after-restart", [], phone);
  assert.equal(repeated.ok, true);
  assert.equal(restarted.sends.length, 1);
  assert.deepEqual((await restarted.conversations.getMessages(jid)).map((message) => message.text), ["Histórico original", "Resultado da reserva"]);
  const conversation = await restarted.conversations.getConversation(jid);
  assert.equal(conversation.status, "human");
  assert.equal(conversation.handoffPending, false);
  assert.equal(conversation.unread, 4);
});
