const { test } = require("node:test");
const assert = require("node:assert/strict");
const { saveAutomaticHumanHandoff, buildRecord } = require("../contactControlStore");
const { createContactModeSetter, applyContactModeRequest } = require("../contactModeMutations");
const { buildHumanHandoffEvent } = require("../humanHandoffAlerts");

const jid = "5562999999999@s.whatsapp.net";
const extra = { phone: "5562999999999", updatedBy: "bot_handoff", handoffPending: true };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

function fakeDatabase(initial = null) {
  let data = initial;
  let version = 0;
  let beforeCommit;
  const replace = (value) => { data = value ? { ...value } : null; version++; };
  const ref = {
    set: async (value) => replace({ ...data, ...value }),
    delete: async () => replace(null),
  };
  return {
    collection: () => ({ doc: () => ref }),
    replace,
    record: () => data,
    beforeCommit: (hook) => { beforeCommit = hook; },
    async runTransaction(action) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const readVersion = version;
        let write;
        const result = await action({
          get: async () => {
            const snapshot = data ? { ...data } : null;
            return { exists: snapshot !== null, data: () => snapshot };
          },
          set: (_ref, value) => { write = value; },
        });
        if (beforeCommit) {
          const hook = beforeCommit;
          beforeCommit = null;
          await hook();
        }
        if (version !== readVersion) continue;
        if (write) replace({ ...data, ...write });
        return result;
      }
      throw new Error("MOCK_TRANSACTION_CONFLICT");
    },
  };
}

function setterFor(db, options = {}) {
  const controls = new Map();
  const statuses = [];
  const setMode = createContactModeSetter({
    ensureLoaded: async () => {}, controls,
    store: {
      saveAutomaticHumanHandoff: (target, value) => saveAutomaticHumanHandoff(target, value, { db, now: () => 1_000 }),
      save: async (target, mode, value) => {
        const saved = buildRecord(target, mode, value);
        db.replace(saved);
        return saved;
      },
      remove: async () => db.replace(null),
    },
    getConfig: async () => ({}),
    setConversationStatus: async (target, mode, value) => statuses.push({ target, mode, ...value }),
    getPendingReplies: () => new Map(),
    normalizePhone: (value) => value || "", normalizeName: (value) => value || "",
    now: () => 1_000,
    ...options,
  });
  return { setMode, controls, statuses };
}

test("transação revalida tomada pelo operador ou bloqueio antes de persistir pausa automática", async () => {
  for (const mode of ["human", "blocked"]) {
    const db = fakeDatabase();
    const operator = buildRecord(jid, mode, { updatedBy: "operator@fazenda", handoffPending: false });
    db.beforeCommit(() => db.replace(operator));
    const result = await saveAutomaticHumanHandoff(jid, extra, { db, now: () => 1_000 });
    assert.equal(result.applied, false);
    assert.deepEqual(result.record, operator);
    assert.deepEqual(db.record(), operator);
  }
});

test("timestamp e sourceMessageId são estáveis quando a transação é repetida", async () => {
  const db = fakeDatabase();
  const first = await saveAutomaticHumanHandoff(jid, extra, { db, now: () => 1_000 });
  const repeated = await saveAutomaticHumanHandoff(jid, extra, { db, now: () => 2_000 });
  const makeEvent = (record) => buildHumanHandoffEvent({ phone: record.phone, requestedAt: record.handoffRequestedAt, jid });
  assert.equal(first.applied, true);
  assert.equal(repeated.applied, true);
  assert.equal(makeEvent(first.record).sourceMessageId, makeEvent(repeated.record).sourceMessageId);
  db.replace({ mode: "bot" });
  const next = await saveAutomaticHumanHandoff(jid, extra, { db, now: () => 3_000 });
  assert.notEqual(makeEvent(first.record).sourceMessageId, makeEvent(next.record).sourceMessageId);
});

test("operador ou bloqueio durante carregamento da config impede side effects da pausa automática", async () => {
  for (const mode of ["human", "blocked"]) {
    const db = fakeDatabase();
    const entered = deferred();
    const release = deferred();
    const { setMode, controls, statuses } = setterFor(db, {
      getConfig: async () => { entered.resolve(); await release.promise; return {}; },
    });
    const automatic = setMode(jid, "human", extra, { automaticHumanHandoff: true, conversationStatus: { unread: 1 } });
    await entered.promise;
    const operator = buildRecord(jid, mode, { updatedBy: "operator@fazenda", handoffPending: false });
    db.replace(operator);
    release.resolve();
    assert.equal(await automatic, null);
    assert.deepEqual(controls.get(jid), operator);
    assert.deepEqual(statuses, []);
  }
});

test("mutações compartilhadas serializam pausa e tomada para cache e conversa não regredirem", async () => {
  const db = fakeDatabase();
  const entered = deferred();
  const release = deferred();
  let configCalls = 0;
  const { setMode, controls, statuses } = setterFor(db, {
    getConfig: async () => {
      if (++configCalls === 1) { entered.resolve(); await release.promise; }
      return {};
    },
  });
  const automatic = setMode(jid, "human", extra, { automaticHumanHandoff: true, conversationStatus: { unread: 1 } });
  await entered.promise;
  const operator = setMode(jid, "human", { updatedBy: "operator@fazenda", handoffPending: false, handoffRequestedAt: null });
  release.resolve();
  await Promise.all([automatic, operator]);
  assert.equal(db.record().updatedBy, "operator@fazenda");
  assert.equal(db.record().handoffPending, false);
  assert.equal(controls.get(jid).updatedBy, "operator@fazenda");
  assert.equal(statuses.length, 2);
  assert.equal(statuses[0].unread, 1);
  assert.equal(statuses[1].unread, undefined);
});

test("fila de respostas só é resolvida quando a primeira mutação executar", async () => {
  const db = fakeDatabase();
  let ready = false;
  let reads = 0;
  const { setMode } = setterFor(db, {
    getPendingReplies: () => { assert.equal(ready, true); reads++; return new Map(); },
  });
  assert.equal(reads, 0);
  ready = true;
  await setMode(jid, "blocked", { updatedBy: "operator@fazenda" });
  assert.equal(reads, 1);
});

test("migração automática do site fica pendente com episódio persistido para escalar ligação sem resposta", async () => {
  const db = fakeDatabase();
  const { setMode, controls } = setterFor(db);
  const payload = { phone: "5562999999999", name: "Maria", reason: "alteracao_reserva", updatedBy: "site_whatsapp_handoff" };
  const saved = await applyContactModeRequest(setMode, jid, "human", payload);
  const repeated = await applyContactModeRequest(setMode, jid, "human", payload);
  assert.equal(saved.handoffPending, true);
  assert.equal(saved.updatedBy, "bot_handoff");
  assert.equal(saved.handoffRequestedAt, 1_000);
  assert.equal(repeated.handoffRequestedAt, saved.handoffRequestedAt);
  assert.equal(controls.get(jid).handoffPending, true);
  assert.equal(db.record().name, "Maria");
});

test("migração do site não substitui operador ou bloqueio e tomada manual continua sem pendência", async () => {
  for (const mode of ["human", "blocked"]) {
    const operator = buildRecord(jid, mode, { updatedBy: "operator@fazenda", handoffPending: false });
    const db = fakeDatabase(operator);
    const { setMode, statuses } = setterFor(db);
    assert.equal(await applyContactModeRequest(setMode, jid, "human", { updatedBy: "site_whatsapp_handoff" }), null);
    assert.deepEqual(db.record(), operator);
    assert.deepEqual(statuses, []);
  }
  const db = fakeDatabase();
  const { setMode } = setterFor(db);
  const manual = await applyContactModeRequest(setMode, jid, "human", { updatedBy: "operator@fazenda" });
  assert.equal(manual.handoffPending, false);
  assert.equal(manual.handoffRequestedAt, null);
  assert.equal(manual.updatedBy, "operator@fazenda");
});
