const { test } = require("node:test");
const assert = require("node:assert/strict");
const { isOwnerReschedulingOperator, quotedDecisionMessageId, quotedDecisionRequestCode, createOwnerReschedulingDecisionHandler,
  looksLikeReschedulingDecision, loadPendingReschedulingContext } = require("../ownerReschedulingDecisions");

const owner = "5562991150376@s.whatsapp.net";
const input = { phone: "5562991150376", text: "1 PR123", messageId: "incoming-decision-1" };
const fixture = (mode = "human") => {
  const calls = [];
  const replies = new Map();
  const dependencies = {
    getMode: async () => mode,
    decide: async (payload) => { calls.push(payload); return { handled: true, resposta: "Decisão registrada para o pedido PR123." }; },
    sendRecorded: async (jid, text, from, sourceId) => {
      replies.set(sourceId, { jid, text, from });
      return { ok: true };
    },
  };
  return { calls, replies, dependencies };
};

test("somente Uirá canônico ou alias pode encaminhar uma decisão ao backend", () => {
  assert.equal(isOwnerReschedulingOperator("+55 (62) 99115-0376"), true);
  assert.equal(isOwnerReschedulingOperator("556291150376"), true);
  assert.equal(isOwnerReschedulingOperator("5562999999999"), false);
});

test("resposta citada envia stanzaId do alerta sem encaminhar conteúdo ou identidade inventada", () => {
  assert.equal(quotedDecisionMessageId({ extendedTextMessage: { text: "1", contextInfo: { stanzaId: "sent-alert-123" } } }), "sent-alert-123");
  assert.equal(quotedDecisionMessageId({ conversation: "1 PR123" }), "");
  assert.equal(quotedDecisionMessageId(null), "");
});

test("código do cabeçalho citado sobrevive ao messageId perdido na entrega do alerta", () => {
  const heading = "🔁 Autorizar remarcação — PR12AB34CD\nCliente: Maria\n1 — autorizar | 2 — negar";
  assert.equal(quotedDecisionRequestCode({ extendedTextMessage: { contextInfo: { quotedMessage: { conversation: heading } } } }), "PR12AB34CD");
  assert.equal(quotedDecisionRequestCode({ extendedTextMessage: { contextInfo: { quotedMessage: { extendedTextMessage: { text: heading } } } } }), "PR12AB34CD");
  assert.equal(quotedDecisionRequestCode({ extendedTextMessage: { contextInfo: { quotedMessage: { conversation: "Mensagem comum\nPR12AB34CD" } } } }), "");
  assert.equal(quotedDecisionRequestCode({ extendedTextMessage: { contextInfo: { quotedMessage: { conversation: "Autorizar remarcação — PR123" } } } }), "");
});

test("owner em human pode decidir citando alerta e recebe resposta deduplicada no próprio chat", async () => {
  const context = fixture();
  const handler = createOwnerReschedulingDecisionHandler(context.dependencies);
  assert.equal(await handler(owner, { ...input, text: "1", quotedMessageId: "sent-alert-123" }), true);
  assert.deepEqual(context.calls[0], {
    telefoneOperador: input.phone, mensagem: "1", sourceMessageId: input.messageId, quotedMessageId: "sent-alert-123",
  });
  assert.deepEqual(context.replies.get(`rescheduling-owner-decision:${input.messageId}`), {
    jid: owner, text: "Decisão registrada para o pedido PR123.", from: "bot",
  });
  await handler(owner, { ...input, text: "1", quotedMessageId: "sent-alert-123" });
  assert.equal(context.replies.size, 1);
  assert.ok([...context.replies.values()].every((reply) => reply.jid === owner));
});

test("alias do owner preserva telefone real e backend decide ambiguidade de 1 ou 2", async () => {
  const context = fixture("bot");
  context.dependencies.decide = async (payload) => {
    context.calls.push(payload);
    return { handled: true, resposta: "Há mais de um pedido pendente. Responda 2 seguido do código." };
  };
  assert.equal(await createOwnerReschedulingDecisionHandler(context.dependencies)(owner, { ...input, phone: "556291150376", text: "2" }), true);
  assert.equal(context.calls[0].telefoneOperador, "556291150376");
  assert.match([...context.replies.values()][0].text, /mais de um/);
});

test("owner envia código citado como fallback sem escolher entre pedidos no gateway", async () => {
  const context = fixture();
  const handler = createOwnerReschedulingDecisionHandler(context.dependencies);
  assert.equal(await handler(owner, { ...input, text: "1", quotedRequestCode: "PR12AB34CD" }), true);
  assert.equal(context.calls[0].quotedRequestCode, "PR12AB34CD");
  assert.equal(context.calls[0].quotedMessageId, undefined);
  assert.equal(context.calls[0].mensagem, "1");
  const other = fixture();
  assert.equal(await createOwnerReschedulingDecisionHandler(other.dependencies)("customer@lid", {
    ...input, phone: "5562999999999", quotedRequestCode: "PR12AB34CD",
  }), false);
  assert.equal(other.calls.length, 0);
});

test("outro cliente, bloqueio, mensagem antiga ou outbound não chamam decisão nem enviam resposta", async () => {
  for (const [mode, change] of [
    ["bot", { phone: "5562999999999" }], ["blocked", {}], ["unavailable", {}],
    ["human", { old: true }], ["human", { fromMe: true }], ["bot", { messageId: "" }],
  ]) {
    const context = fixture(mode);
    assert.equal(await createOwnerReschedulingDecisionHandler(context.dependencies)(owner, { ...input, ...change }), false);
    assert.equal(context.calls.length, 0);
    assert.equal(context.replies.size, 0);
  }
});

test("handled false mantém fluxo normal sem resposta adicional", async () => {
  const context = fixture();
  context.dependencies.decide = async () => ({ handled: false });
  assert.equal(await createOwnerReschedulingDecisionHandler(context.dependencies)(owner, { ...input, text: "Bom dia" }), false);
  assert.equal(context.replies.size, 0);
});

test("consulta interna comum não chama decisão; resposta numérica, código ou citação podem chamar", async () => {
  const context = fixture();
  const handler = createOwnerReschedulingDecisionHandler(context.dependencies);
  assert.equal(await handler(owner, { ...input, text: "Quantas reservas temos amanhã?" }), false);
  assert.equal(context.calls.length, 0);
  for (const [text, quote] of [["1", ""], ["2 PR123", ""], ["PR123", ""], ["Autorizo", "alert-123"]]) {
    assert.equal(looksLikeReschedulingDecision(text, quote), true);
  }
  assert.equal(looksLikeReschedulingDecision("10 reservas"), false);
  assert.equal(looksLikeReschedulingDecision("2026 foi ótimo"), false);
});

test("falha de endpoint ou contrato não confirma sucesso nem deixa IA repetir a decisão", async () => {
  for (const decide of [async () => { throw new Error("timeout"); }, async () => ({ ok: true })]) {
    const context = fixture();
    context.dependencies.decide = decide;
    assert.equal(await createOwnerReschedulingDecisionHandler(context.dependencies)(owner, input), true);
    assert.match([...context.replies.values()][0].text, /Não consegui confirmar/);
    assert.doesNotMatch([...context.replies.values()][0].text, /(?:autorizada|negada|reserva alterada|remarcada com sucesso)/i);
  }
});

test("resposta vazia ou falha ao enviar não reabre decisão tratada", async () => {
  const context = fixture();
  context.dependencies.decide = async () => ({ handled: true });
  assert.equal(await createOwnerReschedulingDecisionHandler(context.dependencies)(owner, input), true);
  assert.equal(context.replies.size, 0);
  context.dependencies.decide = async () => ({ handled: true, resposta: "Decisão registrada." });
  context.dependencies.sendRecorded = async () => { throw new Error("gateway offline"); };
  assert.equal(await createOwnerReschedulingDecisionHandler(context.dependencies)(owner, input), true);
});

test("aprovação com resposta explicitamente vazia suprime ACK do dono sem fallback nem segundo envio", async () => {
  for (const phone of ["5562991150376", "556291150376"]) {
    for (const resposta of ["", " \n "]) {
      const context = fixture();
      let sends = 0;
      context.dependencies.decide = async (payload) => {
        context.calls.push(payload);
        return { handled: true, resposta };
      };
      context.dependencies.sendRecorded = async () => { sends++; return { ok: true }; };
      const handled = await createOwnerReschedulingDecisionHandler(context.dependencies)(owner, { ...input, phone });
      assert.equal(handled, true);
      assert.equal(context.calls.length, 1);
      assert.equal(sends, 0);
    }
  }
});

test("contexto durável do cliente entra no ask sem consultar mensagens do dono", async () => {
  const calls = [];
  const load = async (payload) => {
    calls.push(payload);
    return { pendente: true, contexto: { codigo: "PR123", dataSolicitada: "2026-12-04", status: "aguardando_aprovacao" } };
  };
  const context = await loadPendingReschedulingContext("5562999999999", "whatsapp_5562999999999", load);
  assert.deepEqual(calls, [{ sessionId: "whatsapp_5562999999999", telefone: "5562999999999" }]);
  assert.equal(context.remarcacao_pendente, true);
  assert.equal(context.remarcacao_contexto.codigo, "PR123");
  for (const phone of ["5562991150376", "556291150376", ""]) {
    assert.deepEqual(await loadPendingReschedulingContext(phone, `whatsapp_${phone}`, load), { remarcacao_pendente: false });
  }
  assert.equal(calls.length, 1);
});

test("contexto indisponível, 404 ou resposta inválida não inventa progresso nem bloqueia FAQ", async () => {
  for (const load of [
    async () => { throw new Error("HTTP_404"); }, async () => { throw new Error("timeout"); },
    async () => ({ pendente: false }), async () => ({ pendente: true, contexto: null }),
    async () => ({ pendente: true, contexto: [] }),
  ]) {
    assert.deepEqual(await loadPendingReschedulingContext("5562999999999", "whatsapp_5562999999999", load), { remarcacao_pendente: false });
  }
});

test("contexto terminal após restart restaura resultado sem afirmar que ainda está pendente", async () => {
  for (const status of ["aprovada", "negada", "exige_atendimento"]) {
    const authoritative = { status, solicitacaoId: "request-123", codigoSolicitacao: "PR1234ABCD", resposta: "Resultado retornado pelo sistema.", proximoCampo: null };
    const result = await loadPendingReschedulingContext("5562999999999", "whatsapp_5562999999999", async () => ({ pendente: false, contexto: authoritative }));
    assert.equal(result.remarcacao_pendente, false);
    assert.equal(result.remarcacao_contexto, authoritative);
    assert.equal(result.remarcacao_contexto.codigoSolicitacao, "PR1234ABCD");
  }
  const unknown = await loadPendingReschedulingContext("5562999999999", "whatsapp_5562999999999", async () => ({ pendente: false, contexto: { status: "inventado", resposta: "Texto sem status conhecido" } }));
  assert.deepEqual(unknown, { remarcacao_pendente: false });
});
