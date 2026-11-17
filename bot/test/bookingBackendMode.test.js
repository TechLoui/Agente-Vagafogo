const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
const answerSource = source.slice(
  source.indexOf("async function answerWithBackend("),
  source.indexOf("// Fila de mensagens por contato"),
);
const flushSource = source.slice(
  source.indexOf("async function flushPendingReplies("),
  source.indexOf("let inactivitySweepRunning"),
);

function gateway(initialMode = "bot") {
  const requests = [];
  const delivered = [];
  let mode = initialMode;
  const jid = "5562999999999@s.whatsapp.net";
  const context = {
    BACKEND_URL: "https://mock-ai.invalid", BACKEND_HISTORY_MESSAGES: 50,
    MAIN_BACKEND_URL: "", INTERNAL_API_TOKEN: "", LOG_LIFECYCLE: false,
    BOT_REPLY_FAILURE_TEXT: "Falha", console, Date, Set, Number, String, Array,
    pendingReplies: new Map(),
    getContactMode: async () => mode,
    realPhone: () => "5562999999999",
    knownNames: new Map([[jid, "Cliente"]]),
    ensureBackendAwake: async () => {},
    loadPendingReschedulingContext: async () => ({}),
    axiosClient: { post: async (url, payload) => {
      requests.push({ url, payload });
      return { data: { resposta: "Qual é a idade da criança?" } };
    } },
    conv: { getMessages: async () => [], addMessage: async () => {}, setStatus: async () => {} },
    queuedClientMessages: () => false,
    compactReplyAgainstRecentBot: reply => reply,
    isRecentExactBotReply: async () => false,
    humanizedSend: async (_jid, reply) => { delivered.push(reply); return { ok: true }; },
    isCustomerDeferringDecision: () => false,
    isCustomerReferringToCompletedVisit: () => false,
    shouldAwaitClient: () => true,
    reportResolvedConversation: async () => {},
    notifyReplyFailure: async (_jid, error) => { throw new Error(error); },
  };
  vm.createContext(context);
  vm.runInContext(answerSource + "\n" + flushSource, context);
  return { context, jid, requests, delivered, setMode: value => { mode = value; } };
}

test("o lote normal do WhatsApp chega ao /ask com reserva completa habilitada", async () => {
  const { context, jid, requests, delivered } = gateway();
  context.pendingReplies.set(jid, {
    texts: [{ id: "one", text: "São duas crianças", ts: 1 }, { id: "two", text: "Quero reservar por aqui", ts: 2 }],
    scheduleVersion: 0, processing: false,
  });
  await context.flushPendingReplies(jid);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].payload.information_only, false);
  assert.equal(requests[0].payload.mode, "whatsapp");
  assert.equal(requests[0].payload.telefone, "5562999999999");
  assert.equal(requests[0].payload.pergunta, "São duas crianças\nQuero reservar por aqui");
  assert.deepEqual(delivered, ["Qual é a idade da criança?"]);
});

test("o modo informativo continua acessivel quando explicitamente solicitado", async () => {
  const { context, jid, requests } = gateway();
  await context.answerWithBackend(jid, [{ id: "one", text: "Olá" }], true);
  assert.equal(requests[0].payload.information_only, true);
  await context.answerWithBackend(jid, [{ id: "two", text: "Quero reservar" }]);
  assert.equal(requests[1].payload.information_only, false);
});

test("contatos com humano ou bloqueados nao chegam a ferramenta de reserva", async () => {
  for (const mode of ["human", "blocked"]) {
    const { context, jid, requests, delivered } = gateway(mode);
    context.pendingReplies.set(jid, { texts: [{ text: "Quero reservar" }], scheduleVersion: 0 });
    await context.flushPendingReplies(jid);
    assert.equal(requests.length, 0);
    assert.equal(delivered.length, 0);
  }
});
