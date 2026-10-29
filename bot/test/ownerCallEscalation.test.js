const { test } = require("node:test");
const assert = require("node:assert/strict");
const { reportsUnansweredCall, OWNER_WHATSAPP_URL, createOwnerCallEscalator } = require("../ownerCallEscalation");
const { shouldActivateHumanHandoff, handoffEpisodeTimestamp } = require("../humanHandoffAlerts");

const jid = "5562999999999@s.whatsapp.net";
const request = { phone: "5562999999999", name: "Maria", text: "Estou tentando ligar, mas não atende" };

function fixture(initial = { mode: "bot" }) {
  let control = { ...initial };
  let clock = 1_000;
  const alerts = new Map();
  const notices = new Map();
  let modeWrites = 0;
  const dependencies = {
    getMode: async () => control.mode,
    getControl: () => control,
    setMode: async (_jid, mode, extra, options) => {
      assert.equal(options.automaticHumanHandoff, true);
      if (!shouldActivateHumanHandoff(control.mode, control)) return null;
      modeWrites++;
      control = { ...control, ...extra, mode, handoffRequestedAt: handoffEpisodeTimestamp(control, clock++) };
      return control;
    },
    notify: async (path, payload) => {
      assert.equal(path, "/internal/agente/eventos/atendimento-humano");
      alerts.set(payload.sourceMessageId, payload);
      return true;
    },
    sendRecorded: async (_jid, text, from, sourceId) => {
      assert.equal(from, "bot");
      notices.set(sourceId, text);
      return { ok: true };
    },
    schedule: () => { throw new Error("UNEXPECTED_RETRY"); },
  };
  return { dependencies, alerts, notices, control: () => control, modeWrites: () => modeWrites,
    change: (value) => { control = value; } };
}

test("reconhece ligação sem atendimento e ignora dúvidas, hipóteses e caso resolvido", () => {
  for (const text of [
    "Estou tentando ligar, mas não atende", "Liguei e ninguém atendeu o telefone",
    "Estou ligando e não estão atendendo", "Não consegui falar por telefone",
    "O telefone só cai na caixa postal", "Ninguém atende o telefone", "Telefone ocupado",
  ]) assert.equal(reportsUnansweredCall(text), true, text);
  for (const text of [
    "oi", "...", "Que horas atendem?", "Posso ligar?", "Se eu ligar e ninguém atender, o que faço?",
    "Liguei e não atendeu, mas agora consegui falar", "Não quero ligar", "Vocês atendem telefone?",
    "Liguei e não atendeu, mas agora atendeu", "Liguei e não atenderam, mas já atenderam",
    "Telefone só chamava, depois atenderam", "Liguei e não atendeu, agora já consegui falar",
    "Não liguei, porque ninguém atende o telefone", "Não tentei ligar, dizem que o telefone não atende",
    "Se eu estiver ligando e ninguém atender, o que faço?", "Se eu tentar ligar e ninguém atender, o que faço?",
  ]) assert.equal(reportsUnansweredCall(text), false, text);
});

test("cliente em bot recebe contato do dono e alerta separado com resumo e link de identidade", async () => {
  const context = fixture();
  const escalate = createOwnerCallEscalator(context.dependencies);
  assert.equal(await escalate(jid, request), true);
  assert.equal(context.control().mode, "human");
  assert.equal(context.control().reason, "ligacao_nao_atendida");
  const [alert] = context.alerts.values();
  assert.equal(alert.telefone, request.phone);
  assert.equal(alert.nome, request.name);
  assert.equal(alert.resumo, request.text);
  assert.equal(alert.motivo, "ligacao_nao_atendida");
  assert.equal(alert.sourceMessageId, `whatsapp-handoff:${request.phone}:1000:owner`);
  assert.match([...context.notices.values()][0], /Uirá, dono da Fazenda/);
  assert.ok([...context.notices.values()][0].includes(OWNER_WHATSAPP_URL));
  assert.doesNotMatch([...context.notices.values()][0], /(?:em \d|minutos|vai responder|foi atendid)/i);
});

test("human pendente mantém episódio e deduplica alerta/contato em repetição, reticências e restart", async () => {
  const context = fixture({ mode: "human", updatedBy: "bot_handoff", handoffPending: true, handoffRequestedAt: 500 });
  let escalate = createOwnerCallEscalator(context.dependencies);
  await escalate(jid, request);
  await escalate(jid, { ...request, text: "..." });
  escalate = createOwnerCallEscalator(context.dependencies);
  await escalate(jid, { ...request, text: "Liguei e ninguém atendeu o telefone" });
  assert.equal(context.control().handoffRequestedAt, 500);
  assert.equal(context.alerts.size, 1);
  assert.equal(context.notices.size, 1);
  assert.ok([...context.alerts.keys()][0].endsWith(":500:owner"));
});

test("migração legada exata do site pode escalar ao dono e ganha episódio sem assumir operador", async () => {
  const context = fixture({ mode: "human", updatedBy: "site_whatsapp_handoff", handoffPending: false, handoffRequestedAt: null });
  assert.equal(await createOwnerCallEscalator(context.dependencies)(jid, request), true);
  assert.equal(context.control().handoffPending, true);
  assert.equal(context.control().updatedBy, "bot_handoff");
  assert.equal(context.control().handoffRequestedAt, 1_000);
  assert.equal(context.alerts.size, 1);
  assert.equal(context.notices.size, 1);
});

test("operador, bloqueio, controle indisponível e mensagem antiga impedem escalada automática", async () => {
  for (const control of [
    { mode: "human", updatedBy: "operator@fazenda", handoffPending: false },
    { mode: "human", updatedBy: "operator@fazenda", handoffPending: true },
    { mode: "blocked" }, { mode: "unavailable" },
  ]) {
    const context = fixture(control);
    assert.equal(await createOwnerCallEscalator(context.dependencies)(jid, request), false);
    assert.equal(context.modeWrites(), 0);
    assert.equal(context.alerts.size, 0);
    assert.equal(context.notices.size, 0);
  }
  const context = fixture();
  assert.equal(await createOwnerCallEscalator(context.dependencies)(jid, { ...request, old: true }), false);
  assert.equal(context.modeWrites(), 0);
});

test("transação negada por tomada concorrente não avisa dono nem responde automaticamente", async () => {
  const context = fixture();
  const setMode = context.dependencies.setMode;
  context.dependencies.setMode = async (...args) => {
    context.change({ mode: "human", updatedBy: "operator@fazenda", handoffPending: false });
    return setMode(...args);
  };
  assert.equal(await createOwnerCallEscalator(context.dependencies)(jid, request), false);
  assert.equal(context.alerts.size, 0);
  assert.equal(context.notices.size, 0);
  assert.equal(context.control().updatedBy, "operator@fazenda");
});

test("mensagem do próprio Uirá não recebe seu contato nem dispara alerta para ele mesmo", async () => {
  for (const phone of ["5562991150376", "556291150376", "+55 (62) 99115-0376"]) {
    const context = fixture();
    const input = { ...request, phone, text: "Liguei para o cliente e ninguém atende o telefone" };
    assert.equal(await createOwnerCallEscalator(context.dependencies)(`${phone}@s.whatsapp.net`, input), false);
    assert.equal(context.modeWrites(), 0);
    assert.equal(context.alerts.size, 0);
    assert.equal(context.notices.size, 0);
  }
});
