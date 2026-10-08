const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isCustomerDeferringDecision,
  isCustomerReferringToCompletedVisit,
  nextInactivityStage,
  shouldAwaitClient,
} = require("../conversationLifecycle");

test("encerra o ciclo quando o cliente decide avaliar e voltar depois", () => {
  assert.equal(
    isCustomerDeferringDecision("Vou decidir e se for eu compro o ingresso aí"),
    true,
  );
  assert.equal(isCustomerDeferringDecision("Depois eu volto e falo com vocês"), true);
  assert.equal(isCustomerDeferringDecision("Qualquer coisa eu chamo"), true);
});

test("nao confunde decisao imediata nem pergunta com adiamento", () => {
  assert.equal(isCustomerDeferringDecision("Vou decidir agora pelo WhatsApp"), false);
  assert.equal(isCustomerDeferringDecision("Se eu for hoje, ainda tem vaga?"), false);
});

test("convite passivo nao agenda retomada automatica", () => {
  assert.equal(
    shouldAwaitClient("Se quiser garantir a vaga, conclua pelo site. Quando decidir, é só me chamar."),
    false,
  );
  assert.equal(shouldAwaitClient("Combinado! Fico à disposição."), false);
  assert.equal(
    shouldAwaitClient(
      "Finalize pelo link https://vagafogo.com.br/reservar?agent_checkout=abc&data=2026-10-05. Assim que o pagamento for identificado, a confirmação será automática.",
    ),
    false,
  );
});

test("pergunta ou solicitacao direta continua aguardando cliente", () => {
  assert.equal(shouldAwaitClient("Quer que eu faça a reserva para hoje?"), true);
  assert.equal(shouldAwaitClient("Pode me informar quantas pessoas irão?"), true);
});

test("reconhece que a reserva mencionada pertence a uma visita ja realizada", () => {
  assert.equal(isCustomerReferringToCompletedVisit("07/09 fiz sim. Mas ja fui"), true);
  assert.equal(isCustomerReferringToCompletedVisit("Essa reserva ja passou, eu ja visitei."), true);
});

test("nao confunde visita encerrada com acesso ao site", () => {
  assert.equal(isCustomerReferringToCompletedVisit("Ja fui ao site e quero reservar para amanha"), false);
});

test("inatividade envia uma unica retomada antes da suspensao", () => {
  const startedAt = 1_000;
  const reminderAtMs = 75 * 60 * 1000;
  const suspendAtMs = 120 * 60 * 1000;
  assert.equal(nextInactivityStage({ currentStage: 0, awaitingSince: startedAt, now: startedAt + reminderAtMs - 1, reminderAtMs, suspendAtMs }), 0);
  assert.equal(nextInactivityStage({ currentStage: 0, awaitingSince: startedAt, now: startedAt + reminderAtMs, reminderAtMs, suspendAtMs }), 2);
  assert.equal(nextInactivityStage({ currentStage: 2, awaitingSince: startedAt, now: startedAt + suspendAtMs - 1, reminderAtMs, suspendAtMs }), 0);
  assert.equal(nextInactivityStage({ currentStage: 2, awaitingSince: startedAt, now: startedAt + suspendAtMs, reminderAtMs, suspendAtMs }), 3);
});

test("inatividade atrasada vai direto para suspensao sem mandar dois textos juntos", () => {
  const startedAt = 1_000;
  assert.equal(nextInactivityStage({
    currentStage: 0,
    awaitingSince: startedAt,
    now: startedAt + 121 * 60 * 1000,
    reminderAtMs: 75 * 60 * 1000,
    suspendAtMs: 120 * 60 * 1000,
  }), 3);
});
