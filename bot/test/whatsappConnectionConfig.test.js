"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createWhatsAppVersionResolver } = require("../whatsappConnectionConfig");

const OLD = [2, 3000, 1043857760];
const LIVE = [2, 3000, 1056616254];
const NEXT = [2, 3000, 1056616255];
const success = (version) => ({ version: [...version], isLatest: true });
function setup(overrides = {}) {
  let instant = Date.parse("2026-11-30T15:00:00Z");
  const calls = [], logs = [];
  const resolver = createWhatsAppVersionResolver({
    fetchLatestBaileysVersion: async (options) => { calls.push({ source: "baileys", options }); return success(OLD); },
    fetchLatestWaWebVersion: async (options) => { calls.push({ source: "wa_web", options }); return success(LIVE); },
    logger: { info: (...data) => logs.push(data), warn: (...data) => logs.push(data) },
    now: () => instant,
    ...overrides,
  });
  return { resolver, calls, logs, advance: (ms) => { instant += ms; } };
}

test("normal resolution uses repository once, caches for the cooldown, and returns detached diagnostics", async () => {
  const f = setup();
  const first = await f.resolver.resolve();
  assert.deepEqual(first, { version: OLD, source: "baileys", checkedAt: "2026-11-30T15:00:00.000Z" });
  first.version[0] = 99;
  const diagnostic = f.resolver.getDiagnostics(); diagnostic.version[1] = 99;
  assert.deepEqual((await f.resolver.resolve()).version, OLD);
  f.advance(299999); await f.resolver.resolve(); assert.equal(f.calls.length, 1);
  f.advance(1); await f.resolver.resolve(); assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls.map((item) => item.source), ["baileys", "baileys"]);
  assert.equal(f.calls[0].options.timeout, 10000); assert.ok(f.calls[0].options.signal instanceof AbortSignal);
});

test("new pairing prefers live WA, and repeated QR polls reuse the same cached result", async () => {
  const f = setup();
  const first = await f.resolver.resolve({ newPairing: true });
  assert.equal(first.source, "wa_web"); assert.deepEqual(first.version, LIVE);
  for (let i = 0; i < 10; i++) await f.resolver.resolve({ newPairing: true });
  assert.deepEqual(f.calls.map((item) => item.source), ["wa_web"]);
  f.advance(300000); await f.resolver.resolve({ newPairing: true });
  assert.deepEqual(f.calls.map((item) => item.source), ["wa_web", "wa_web"]);
});

test("switching from cached normal resolution to pairing permits one immediate live refresh", async () => {
  const f = setup();
  await f.resolver.resolve();
  const fresh = await f.resolver.resolve({ newPairing: true });
  assert.equal(fresh.source, "wa_web"); assert.deepEqual(fresh.version, LIVE);
  await f.resolver.resolve({ newPairing: true }); await f.resolver.resolve();
  assert.deepEqual(f.calls.map((item) => item.source), ["baileys", "wa_web"]);
});

test("internal isLatest false fallback is rejected, with safe diagnostics and a valid alternate source", async () => {
  const SECRET = "SECRET_TOKEN_AND_HEADERS_MUST_NEVER_APPEAR";
  const f = setup({ fetchLatestBaileysVersion: async () => ({ version: OLD, isLatest: false, error: {
    message: SECRET, config: { headers: { authorization: SECRET } },
  } }) });
  const result = await f.resolver.resolve();
  assert.equal(result.source, "wa_web"); assert.deepEqual(result.version, LIVE);
  assert.equal(f.resolver.getDiagnostics().lastFetchError, "baileys:not_latest");
  assert.doesNotMatch(JSON.stringify([f.logs, f.resolver.getDiagnostics()]), /SECRET_TOKEN|authorization|config|headers/);
});

test("only an exact safe integer triple is accepted, never a string, extra component or malformed number", async () => {
  for (const version of [null, "2.3000.1", [2, 3000], [2, , 1], [2, 3000, 1, 2], [2, 3000, "1"], [2, 3000, -1],
    [2, 3000, 1.2], [2, 3000, Infinity], [2, 3000, NaN], [2, 3000, Number.MAX_SAFE_INTEGER + 1], [0, 3000, 1]]) {
    const f = setup({ fetchLatestBaileysVersion: async () => ({ version, isLatest: true }) });
    const result = await f.resolver.resolve();
    assert.equal(result.source, "wa_web"); assert.equal(f.resolver.getDiagnostics().lastFetchError, "baileys:invalid_version");
  }
});

test("405 refreshes once immediately and cannot fall back to the same rejected numeric version from another source", async () => {
  let webVersion = OLD;
  const sources = [];
  const f = setup({
    fetchLatestBaileysVersion: async () => { sources.push("baileys"); return success(OLD); },
    fetchLatestWaWebVersion: async () => { sources.push("wa_web"); return success(webVersion); },
  });
  await f.resolver.resolve(); f.resolver.rejectCurrentVersion();
  await assert.rejects(f.resolver.resolve(), { message: "WA_VERSION_UNAVAILABLE", code: "WA_VERSION_UNAVAILABLE" });
  assert.deepEqual(sources, ["baileys", "wa_web", "baileys"]);
  assert.equal(f.resolver.getDiagnostics().lastFetchError, "wa_web:rejected_version;baileys:rejected_version");
  for (let i = 0; i < 5; i++) {
    f.resolver.rejectCurrentVersion();
    await assert.rejects(f.resolver.resolve(), { code: "WA_VERSION_UNAVAILABLE" });
  }
  assert.equal(sources.length, 3);
  f.advance(300000); webVersion = LIVE;
  assert.deepEqual((await f.resolver.resolve()).version, LIVE);
  assert.deepEqual(sources, ["baileys", "wa_web", "baileys", "wa_web"]);
});

test("a new protocol/source rejection permits another controlled immediate refresh", async () => {
  let webVersion = LIVE;
  const f = setup({ fetchLatestWaWebVersion: async (options) => { f.calls.push({ source: "wa_web", options }); return success(webVersion); } });
  await f.resolver.resolve(); f.resolver.rejectCurrentVersion();
  assert.equal((await f.resolver.resolve()).source, "wa_web");
  f.resolver.rejectCurrentVersion(); webVersion = NEXT;
  const result = await f.resolver.resolve();
  assert.deepEqual(result.version, NEXT); assert.equal(result.source, "wa_web");
  assert.deepEqual(f.calls.map((item) => item.source), ["baileys", "wa_web", "wa_web"]);
});

test("pairing may fall back to a fresh repository success but does not retry WA on each poll", async () => {
  let calls = 0;
  const f = setup({ fetchLatestWaWebVersion: async () => { calls++; throw new Error("SECRET network URL and token"); } });
  assert.equal((await f.resolver.resolve({ newPairing: true })).source, "baileys");
  for (let i = 0; i < 5; i++) await f.resolver.resolve({ newPairing: true });
  assert.equal(calls, 1);
  assert.equal(f.resolver.getDiagnostics().lastFetchError, "wa_web:fetch_failed");
  assert.doesNotMatch(JSON.stringify(f.logs), /SECRET|token/);
});

test("simultaneous normal calls are single-flight, and a pairing request upgrades the same in-flight operation", async () => {
  let finishRepository;
  const sources = [];
  const f = setup({
    fetchLatestBaileysVersion: () => { sources.push("baileys"); return new Promise((resolve) => { finishRepository = resolve; }); },
    fetchLatestWaWebVersion: async () => { sources.push("wa_web"); return success(LIVE); },
  });
  const normal = f.resolver.resolve(), other = f.resolver.resolve();
  assert.equal(normal, other);
  // Let the repository fetch actually start before the new pairing request.
  await Promise.resolve(); await Promise.resolve();
  const pairing = f.resolver.resolve({ newPairing: true }); assert.equal(normal, pairing);
  finishRepository(success(OLD));
  const result = await normal;
  assert.equal(result.source, "wa_web"); assert.deepEqual(result.version, LIVE);
  assert.deepEqual(sources, ["baileys", "wa_web"]);
});

test("both failed sources produce a safe error and bounded requests rather than a request on every poll", async () => {
  let calls = 0;
  const fail = async () => { calls++; throw { message: "SECRET", response: { headers: { token: "SECRET" } } }; };
  const f = setup({ fetchLatestBaileysVersion: fail, fetchLatestWaWebVersion: fail });
  await assert.rejects(f.resolver.resolve({ newPairing: true }), { code: "WA_VERSION_UNAVAILABLE" });
  await assert.rejects(f.resolver.resolve({ newPairing: true }), { code: "WA_VERSION_UNAVAILABLE" });
  assert.equal(calls, 2);
  assert.deepEqual(f.resolver.getDiagnostics(), { lastFetchError: "wa_web:fetch_failed;baileys:fetch_failed" });
  assert.doesNotMatch(JSON.stringify(f.logs), /SECRET|headers|token/);
  f.advance(300000); await assert.rejects(f.resolver.resolve({ newPairing: true }), { code: "WA_VERSION_UNAVAILABLE" });
  assert.equal(calls, 4);
});

test("timeout bounds fetchers that ignore their own timeout and provides valid Axios timeout plus AbortSignal", async () => {
  const options = [];
  const never = (received) => { options.push(received); return new Promise(() => {}); };
  const f = setup({ fetchLatestBaileysVersion: never, fetchLatestWaWebVersion: never, timeoutMs: 15 });
  const started = Date.now();
  await assert.rejects(f.resolver.resolve(), { code: "WA_VERSION_UNAVAILABLE" });
  assert.ok(Date.now() - started < 1000, "two fetchers must finish within a bounded timeout");
  assert.equal(options.length, 2);
  assert.ok(options.every((value) => value.timeout === 15 && value.signal instanceof AbortSignal && value.signal.aborted));
  assert.equal(f.resolver.getDiagnostics().lastFetchError, "baileys:timeout;wa_web:timeout");
});

test("later mutation of a fetched tuple cannot change the cached version", async () => {
  const version = [...OLD];
  const f = setup({ fetchLatestBaileysVersion: async () => ({ version, isLatest: true }) });
  await f.resolver.resolve(); version[2] = 1;
  assert.deepEqual(f.resolver.getDiagnostics().version, OLD);
  assert.deepEqual((await f.resolver.resolve()).version, OLD);
});
