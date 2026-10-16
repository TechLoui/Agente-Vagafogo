const test = require("node:test");
const assert = require("node:assert/strict");
const { claimDispatchSlot, sampleGapMs, MIN_GAP_SECONDS, MAX_GAP_SECONDS } = require("../dispatchPacer");

test("intervalo variavel respeita o piso de um minuto", () => {
  assert.ok(MIN_GAP_SECONDS >= 60);
  assert.ok(MAX_GAP_SECONDS >= MIN_GAP_SECONDS);
  assert.equal(sampleGapMs(() => 0), MIN_GAP_SECONDS * 1000);
  assert.equal(sampleGapMs(() => 0.999999), MAX_GAP_SECONDS * 1000);
});

test("um relogio compartilhado bloqueia tipos diferentes", async () => {
  let data = {};
  const db = {
    collection: () => ({ doc: () => ({}) }),
    runTransaction: async (callback) => callback({
      get: async () => ({ data: () => data }),
      set: (_ref, value) => { data = { ...data, ...value }; },
    }),
  };
  const first = await claimDispatchSlot("confirmacao_reserva", { db, now: 1000, random: () => 0 });
  const second = await claimDispatchSlot("campanha", { db, now: 2000, random: () => 0 });
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, false);
  assert.equal(second.retryAfterMs, MIN_GAP_SECONDS * 1000 - 1000);
});
