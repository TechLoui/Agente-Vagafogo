const test = require("node:test");
const assert = require("node:assert/strict");
const {
  classifyDispatchValidity,
  currentDateKey,
  normalizeDateKey,
} = require("../dispatchExpiry");

const now = new Date("2026-10-14T15:00:00.000Z");

test("calcula a data atual no fuso de Sao Paulo", () => {
  assert.equal(currentDateKey(now), "2026-10-14");
});

test("descarta disparos cuja data limite ja passou", () => {
  assert.equal(classifyDispatchValidity("2026-10-13", now), "expirado");
});

test("permite disparos de hoje e do futuro", () => {
  assert.equal(classifyDispatchValidity("2026-10-14", now), "valido");
  assert.equal(classifyDispatchValidity("2026-10-15", now), "valido");
});

test("mantem mensagens sem validade explicita e rejeita data invalida", () => {
  assert.equal(classifyDispatchValidity(undefined, now), "sem_validade");
  assert.equal(classifyDispatchValidity("2026-02-31", now), "data_invalida");
  assert.equal(normalizeDateKey("2026-02-31"), "");
});
