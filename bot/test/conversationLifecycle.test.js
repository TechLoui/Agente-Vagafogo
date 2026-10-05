const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isCustomerDeferringDecision,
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
