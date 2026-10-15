const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildRecord } = require("../contactControlStore");

test("encaminhamento humano guarda identificador persistente até a equipe assumir", () => {
  const pending = buildRecord("5562999999999@s.whatsapp.net", "human", {
    updatedBy: "bot_handoff",
    handoffPending: true,
    handoffRequestedAt: 1_000,
  });
  assert.equal(pending.handoffPending, true);
  assert.equal(pending.handoffRequestedAt, 1_000);

  const waiting = buildRecord(pending.jid, "human", {
    ...pending,
    updatedBy: "client_activity",
  });
  assert.equal(waiting.handoffPending, true);
  assert.equal(waiting.handoffRequestedAt, 1_000);

  const assumed = buildRecord(pending.jid, "human", {
    ...waiting,
    updatedBy: "atendente@vagafogo.com.br",
    handoffPending: false,
    handoffRequestedAt: null,
  });
  assert.equal(assumed.handoffPending, false);
  assert.equal(assumed.handoffRequestedAt, null);
});
