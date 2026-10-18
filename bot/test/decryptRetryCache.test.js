const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createDecryptRetryCache, shouldResetSignalSession } = require("../decryptRetryCache");

test("mantem limite de retentativas da mesma mensagem apos del do Baileys", () => {
  const cache = createDecryptRetryCache();
  cache.set("message-1:peer", 3);
  cache.del("message-1:peer");
  assert.equal(cache.get("message-1:peer"), 3);
  assert.equal(cache.get("message-2:peer"), undefined);
  cache.set("message-2:peer", 1);
  assert.equal(cache.get("message-2:peer"), 1);
});

test("expira contadores antigos e permite limpar em reinicializacao manual", async () => {
  const cache = createDecryptRetryCache(1);
  cache.set("old:peer", 3);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(cache.get("old:peer"), undefined);
  cache.set("current:peer", 2);
  cache.clear();
  assert.equal(cache.get("current:peer"), undefined);
});

test("nao apaga sessoes de outros dispositivos quando falta uma sessao", () => {
  assert.equal(shouldResetSignalSession("No session record"), false);
  assert.equal(shouldResetSignalSession("Invalid PreKey ID"), false);
  assert.equal(shouldResetSignalSession("Bad MAC"), true);
});
