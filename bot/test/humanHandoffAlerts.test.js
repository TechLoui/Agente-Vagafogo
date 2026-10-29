const { test } = require("node:test");
const assert = require("node:assert/strict");
const { shouldActivateHumanHandoff, serializeHumanHandoffs, handoffEpisodeTimestamp, buildHumanHandoffEvent, notifyHumanHandoffWithRetry } = require("../humanHandoffAlerts");

const event = () => buildHumanHandoffEvent({
  phone: "+55 (62) 99999-9999", name: "Maria", jid: "resolved@lid",
  reason: "alteracao_reserva", summary: "Cliente pede trocar a data da reserva para 01/11.", requestedAt: 1_000,
});

test("pausa automática preserva conversa assumida por operador e bloqueios", () => {
  assert.equal(shouldActivateHumanHandoff("bot"), true);
  assert.equal(shouldActivateHumanHandoff("blocked", { updatedBy: "admin" }), false);
  assert.equal(shouldActivateHumanHandoff("unavailable"), false);
  assert.equal(shouldActivateHumanHandoff("human", { handoffPending: false, updatedBy: "operador@fazenda" }), false);
  assert.equal(shouldActivateHumanHandoff("human", { handoffPending: true, updatedBy: "operador@fazenda" }), false);
  assert.equal(shouldActivateHumanHandoff("human", { handoffPending: false, updatedBy: "bot_handoff" }), false);
  assert.equal(shouldActivateHumanHandoff("human", { handoffPending: true, updatedBy: "bot_handoff" }), true);
  assert.equal(shouldActivateHumanHandoff("human", { handoffPending: true, updatedBy: "client_activity" }), true);
  assert.equal(shouldActivateHumanHandoff("human", { updatedBy: "bot_handoff" }), true);
  assert.equal(shouldActivateHumanHandoff("human", { handoffPending: false, updatedBy: "site_whatsapp_handoff" }), true);
  for (const updatedBy of ["panel_reply", "human_reply", "client_activity"]) {
    assert.equal(shouldActivateHumanHandoff("human", { handoffPending: false, updatedBy }), false);
  }
});

test("evento humano leva identidade, motivo e resumo com chave estável do episódio", () => {
  const payload = event();
  assert.deepEqual(payload, {
    telefone: "5562999999999", nome: "Maria", jid: "resolved@lid",
    motivo: "alteracao_reserva", resumo: "Cliente pede trocar a data da reserva para 01/11.",
    sessionId: "whatsapp_5562999999999", sourceMessageId: "whatsapp-handoff:5562999999999:1000",
  });
  assert.equal(buildHumanHandoffEvent({ phone: "123", requestedAt: 1_000 }), null);
  assert.equal(buildHumanHandoffEvent({ phone: payload.telefone }), null);
  assert.equal(event().sourceMessageId, payload.sourceMessageId);
});

test("episódio pendente mantém chave persistida e novo ciclo recebe outra chave", () => {
  const pending = { mode: "human", handoffPending: true, handoffRequestedAt: 1_000 };
  assert.equal(handoffEpisodeTimestamp(pending, 2_000), 1_000);
  assert.equal(handoffEpisodeTimestamp({ ...pending, updatedBy: "client_activity" }, 3_000), 1_000);
  assert.equal(handoffEpisodeTimestamp({ ...pending, handoffPending: false }, 2_000), 2_000);
  assert.equal(handoffEpisodeTimestamp({ mode: "bot" }, 2_000), 2_000);
  assert.equal(handoffEpisodeTimestamp({ ...pending, handoffPending: false }, 1_000), 1_001);
});

test("solicitações concorrentes do mesmo contato usam o mesmo episódio persistido", async () => {
  let control = { mode: "bot" };
  let clock = 1_000;
  const ids = [];
  const activate = serializeHumanHandoffs(async () => {
    const requestedAt = handoffEpisodeTimestamp(control, clock++);
    await Promise.resolve();
    control = { mode: "human", handoffPending: true, handoffRequestedAt: requestedAt };
    ids.push(requestedAt);
  });
  await Promise.all([activate("customer@lid"), activate("customer@lid")]);
  assert.deepEqual(ids, [1_000, 1_000]);
  control = { mode: "bot" };
  await activate("customer@lid");
  assert.equal(ids[2], 1_002);
});

test("retry envia só evento interno com mesma chave, limita tentativas e para no sucesso", async () => {
  const pending = [];
  const calls = [];
  const payload = event();
  const dependencies = {
    notify: async (path, value) => { calls.push({ path, value }); return calls.length === 3; },
    schedule: (callback, delay) => { pending.push({ callback, delay }); return { unref() {} }; },
  };
  assert.equal(await notifyHumanHandoffWithRetry(payload, dependencies), false);
  assert.equal(pending[0].delay, 15_000);
  await pending.shift().callback();
  assert.equal(pending[0].delay, 60_000);
  assert.equal(await pending.shift().callback(), true);
  assert.equal(pending.length, 0);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ path, value }) => path === "/internal/agente/eventos/atendimento-humano"
    && value.sourceMessageId === payload.sourceMessageId && value === payload));
});

test("falha persistente encerra após três tentativas sem loop", async () => {
  const pending = [];
  let calls = 0;
  const dependencies = {
    notify: async () => { calls++; throw new Error("offline"); },
    schedule: (callback) => { pending.push(callback); },
  };
  await notifyHumanHandoffWithRetry(event(), dependencies);
  while (pending.length) await pending.shift()();
  assert.equal(calls, 3);
});

test("retorno ao bot ou equipe assumindo cancela retry obsoleto", async () => {
  const pending = [];
  let current = true;
  let calls = 0;
  const dependencies = {
    notify: async () => { calls++; return false; },
    isCurrent: async () => current,
    schedule: (callback) => { pending.push(callback); },
  };
  await notifyHumanHandoffWithRetry(event(), dependencies);
  current = false;
  await pending.shift()();
  assert.equal(calls, 1);
  assert.equal(pending.length, 0);
});

test("sucesso inicial não agenda retry e evento sem chave não é enviado", async () => {
  let calls = 0;
  const dependencies = {
    notify: async () => { calls++; return true; },
    schedule: () => { throw new Error("UNEXPECTED_RETRY"); },
  };
  assert.equal(await notifyHumanHandoffWithRetry(event(), dependencies), true);
  assert.equal(await notifyHumanHandoffWithRetry({}, dependencies), false);
  assert.equal(calls, 1);
});
