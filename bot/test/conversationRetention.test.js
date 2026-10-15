const { test } = require("node:test");
const assert = require("node:assert/strict");
const { retainedMessages, SESSION_TTL_MS } = require("../conversationsStore");

test("historico do WhatsApp nunca ultrapassa sete dias", () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  assert.ok(SESSION_TTL_MS <= 7 * day);
  const messages = [
    { id: "old", ts: now - 8 * day },
    { id: "recent", ts: now - 6 * day },
  ];
  assert.deepEqual(retainedMessages(messages, now).map((item) => item.id), ["recent"]);
});

test("limita o tamanho do historico persistido sem perder as mensagens recentes", () => {
  const now = Date.now();
  const messages = Array.from({ length: 120 }, (_, index) => ({ id: String(index), ts: now - 120 + index, text: "x".repeat(12_000) }));
  const retained = retainedMessages(messages, now);
  assert.ok(Buffer.byteLength(JSON.stringify(retained), "utf8") <= 700_000);
  assert.equal(retained.at(-1).id, "119");
  assert.ok(retained.length < messages.length);
});
