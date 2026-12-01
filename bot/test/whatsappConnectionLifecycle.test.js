const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const botDirectory = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(botDirectory, "index.js"), "utf8");
const deferred = () => { let resolve; const promise = new Promise((yes) => { resolve = yes; }); return { promise, resolve }; };
const settle = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };

// Load the entire entrypoint, including its actual HTTP handlers and connection
// state machine. Every boundary that could touch a socket, file, account or
// remote store is replaced; no Express server or startup cron is launched.
function gateway({ paired = false, authGate = null, clearGate = null, qrEncoder = async () => "data:image/png;base64,U1lOVEhFVElD" } = {}) {
  const routes = new Map(), timers = new Map(), sockets = [], logs = [], fsRemovals = [], revokedAuthLoads = [];
  let now = Date.parse("2026-11-30T12:00:00Z"), nextTimer = 1, authLoads = 0, clearCount = 0;
  let webLookups = 0, baileysLookups = 0;
  let auth = { creds: { registered: paired, ...(paired ? { me: { id: "5562000000000:1@s.whatsapp.net" } } : {}) }, keys: { get: async () => ({}), set: async () => {} } };
  class ClockDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super(now); }
    static now() { return now; }
  }
  const timeout = (callback, delay = 0) => {
    const token = { id: nextTimer++, unref() { return this; } };
    timers.set(token, { callback, due: now + Number(delay), delay: Number(delay) });
    return token;
  };
  const logger = {};
  for (const level of ["log", "info", "warn", "error", "debug", "trace", "fatal"]) logger[level] = (...args) => logs.push([level, ...args]);
  logger.child = () => logger;
  const app = { use() {}, listen() { return { close() {} }; } };
  for (const method of ["get", "post", "delete", "patch", "put", "options"]) {
    app[method] = (route, ...handlers) => routes.set(`${method.toUpperCase()} ${route}`, handlers.flat());
  }
  const express = () => app;
  express.json = () => (_req, _res, next) => next();
  const networkForbidden = async () => { throw new Error("Network is forbidden in WhatsApp lifecycle tests"); };
  const connectionConfig = require(path.join(botDirectory, "whatsappConnectionConfig"));
  const dependencies = {
    express, cors: () => (_req, _res, next) => next(),
    axios: { create: () => ({ get: networkForbidden, post: networkForbidden, request: networkForbidden }) },
    fs: { rmSync: (...args) => fsRemovals.push(args), existsSync: () => false, readdirSync: () => [] },
    path, qrcode: { toDataURL: qrEncoder }, "qrcode-terminal": { generate() {} },
    pino: () => logger, sharp: () => { throw new Error("Media processing is not part of this fixture"); },
    dotenv: { config() {} },
    "firebase-admin": { auth: () => ({ verifyIdToken: networkForbidden }), firestore: () => { throw new Error("Real Firestore is forbidden"); } },
    "./firebaseAuthState": {
      firebaseEnabled: () => true, initFirebase: () => null,
      useFirestoreAuthState: async () => {
        const loadNumber = ++authLoads;
        if (authGate) await authGate.promise;
        return { state: auth, saveCreds: async () => {}, revoke: () => revokedAuthLoads.push(loadNumber), clearSessions: async () => 0, listSessionIds: async () => [],
          clearAll: async () => { clearCount++; if (clearGate) await clearGate.promise; auth = { creds: { registered: false }, keys: { get: async () => ({}), set: async () => {} } }; } };
      },
    },
    "./whatsappConnectionConfig": connectionConfig,
    "./signalLogRedaction": { installSignalLogRedaction() {} },
    "./conversationsStore": { SESSION_TTL_MS: 7 * 86400000, hydrate: async () => {}, purgeExpired: async () => {}, list: async () => [], getMessages: async () => [] },
    "./outboundIdempotencyStore": {},
    "./recordedOutbound": { createRecordedOutbound: () => ({ recoverPending: async () => {} }) },
    "./dispatchPacer": { claimDispatchSlot: async () => ({ allowed: true }) },
    "./contactControlStore": { loadAll: async () => [] },
    "./contactModeMutations": { createContactModeSetter: () => async () => {}, applyContactModeRequest: async () => ({}) },
    "./ownerCallEscalation": { createOwnerCallEscalator: () => async () => {} },
    "./ownerReschedulingDecisions": { createOwnerReschedulingDecisionHandler: () => async () => {}, isOwnerReschedulingOperator: () => false, quotedDecisionMessageId: () => null, quotedDecisionRequestCode: () => null, loadPendingReschedulingContext: async () => ({}) },
    "./humanHandoffAlerts": { serializeHumanHandoffs: () => [], buildHumanHandoffEvent: () => ({}), notifyHumanHandoffWithRetry: async () => {} },
  };
  dependencies["@whiskeysockets/baileys"] = {
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    fetchLatestBaileysVersion: async () => { baileysLookups++; return { version: [2, 3000, 101], isLatest: true }; },
    fetchLatestWaWebVersion: async () => { webLookups++; return { version: [2, 4000, 200 + webLookups], isLatest: true }; },
    Browsers: { macOS: (browser) => ["Synthetic macOS", browser, "1.0"], ubuntu: (browser) => ["Synthetic Ubuntu", browser, "1.0"] },
    useMultiFileAuthState: networkForbidden,
    makeCacheableSignalKeyStore: (keys) => keys,
    proto: { WebMessageInfo: { StubType: { CIPHERTEXT: 2 } } },
    default: (options) => {
      const handlers = new Map();
      const socket = { options, handlers, endCalls: [], user: { id: "5562000000000:1@s.whatsapp.net" },
        ev: { on: (event, callback) => handlers.set(event, callback) },
        end: (error) => socket.endCalls.push(error?.message), logout: async () => {} };
      sockets.push(socket);
      return socket;
    },
  };
  const pureModules = new Set(["./decryptRetryCache", "./conversationLifecycle", "./siteChatRedirect", "./dispatchExpiry"]);
  const context = vm.createContext({
    require: (name) => {
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      if (pureModules.has(name)) return require(path.join(botDirectory, name));
      throw new Error(`Unexpected dependency: ${name}`);
    },
    console: logger, Date: ClockDate, Buffer, URL, URLSearchParams, AbortController, TextEncoder, TextDecoder,
    setTimeout: timeout, clearTimeout: (token) => timers.delete(token),
    setInterval: () => ({ unref() {} }), clearInterval() {},
    process: { env: { REQUIRE_AUTH: "false", LOG_LIFECYCLE: "false", LOG_INCOMING: "false", AUTH_ON_DISK: "false" },
      on() {}, uptime: () => 1, exit: () => { throw new Error("The fixture must never exit the process"); } },
    module: { exports: {} }, exports: {}, __dirname: botDirectory,
  });
  vm.runInContext(source + "\nglobalThis.fixtureLifecycle = { startWhatsApp };", context, { filename: path.join(botDirectory, "index.js"), timeout: 2000 });
  async function request(method, route, body = {}) {
    const handlers = routes.get(`${method} ${route}`);
    assert.ok(handlers, `Missing real endpoint ${method} ${route}`);
    let status = 200, result;
    const res = { status(value) { status = value; return this; }, json(value) { result = value; return this; }, set() { return this; } };
    const req = { body, headers: {}, query: {}, params: {} };
    const next = async (index) => handlers[index]?.(req, res, () => next(index + 1));
    await next(0);
    await settle();
    return { status, body: JSON.parse(JSON.stringify(result)) };
  }
  async function emit(socket, update) {
    if (update.connection === "open") { auth.creds.registered = true; auth.creds.me = { id: socket.user.id }; }
    socket.handlers.get("connection.update")(update);
    await settle();
  }
  async function advance(milliseconds) {
    const destination = now + milliseconds;
    for (let iterations = 0; iterations < 30; iterations++) {
      const next = [...timers].filter(([, timer]) => timer.due <= destination).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) { now = destination; await settle(); return; }
      timers.delete(next[0]); now = next[1].due;
      await next[1].callback(); await settle();
    }
    throw new Error("Unexpected timer loop");
  }
  return { request, emit, advance, sockets, logs, fsRemovals, revokedAuthLoads, settle,
    boot: async () => { await context.fixtureLifecycle.startWhatsApp(); await settle(); },
    authLoads: () => authLoads, clears: () => clearCount, registered: () => auth.creds.registered,
    protocolLookups: () => ({ web: webLookups, baileys: baileysLookups }),
  };
}

const close = (code, data = {}) => ({ connection: "close", lastDisconnect: { error: { message: "PRIVATE_ERROR_MESSAGE", output: { statusCode: code }, data } } });

test("real QR endpoint polls single-flight without closing a connecting socket, then reports QR and connected success", async () => {
  const authGate = deferred(), fixture = gateway({ authGate });
  const pending = await Promise.all(Array.from({ length: 5 }, () => fixture.request("GET", "/api/whatsapp/qrcode")));
  assert.ok(pending.every((response) => response.status === 202));
  assert.equal(fixture.authLoads(), 1);
  authGate.resolve(); await fixture.settle();
  assert.equal(fixture.sockets.length, 1);
  const socket = fixture.sockets[0];
  for (let index = 0; index < 5; index++) assert.equal((await fixture.request("GET", "/api/whatsapp/qrcode")).status, 202);
  assert.equal(fixture.sockets.length, 1);
  assert.equal(fixture.authLoads(), 1);
  assert.equal(socket.endCalls.length, 0);
  await fixture.emit(socket, { qr: "PRIVATE_QR_CONTENT" });
  const qr = await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(qr.status, 200);
  assert.match(qr.body.qrCode, /^data:image\/png;base64,/);
  assert.equal(fixture.sockets.length, 1);
  assert.doesNotMatch(JSON.stringify((await fixture.request("GET", "/api/whatsapp/status")).body), /PRIVATE_QR_CONTENT|data:image/);
  await fixture.emit(socket, { connection: "open" });
  const connected = await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(connected.status, 200);
  assert.equal(connected.body.connected, true);
  assert.equal(connected.body.ready, true);
  assert.equal(connected.body.qrCode, undefined);
  assert.equal(fixture.sockets.length, 1);
});

test("405 preserves auth, exposes redacted diagnostics and retries with a refreshed protocol without polling restarting backoff", async () => {
  const fixture = gateway();
  await fixture.request("GET", "/api/whatsapp/qrcode");
  const first = fixture.sockets[0];
  await fixture.emit(first, close(405, { reason: "405", location: "connection", secret: "PRIVATE_AUTH_SECRET", jid: "PRIVATE_JID", nested: { token: "PRIVATE_TOKEN" } }));
  const status = (await fixture.request("GET", "/api/whatsapp/status")).body;
  assert.equal(status.lastDisconnect.statusCode, 405);
  assert.equal(status.lastDisconnect.reason, "405");
  assert.equal(status.lastDisconnect.location, "connection");
  assert.ok(Date.parse(status.lastDisconnect.at));
  assert.match(status.lastError, /405/);
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_|secret|nested|token/i);
  const pending = await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(pending.status, 202);
  assert.ok(pending.body.retryAfterMs > 0);
  for (let index = 0; index < 3; index++) await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(fixture.sockets.length, 1);
  assert.equal(fixture.clears(), 0);
  await fixture.advance(pending.body.retryAfterMs);
  assert.equal(fixture.sockets.length, 2);
  assert.notDeepEqual(fixture.sockets[1].options.version, first.options.version, "A version rejected with 405 cannot be reused from cache");
  assert.equal(fixture.clears(), 0);
  assert.equal(fixture.fsRemovals.length, 0);
});

test("405 on an existing paired session never clears stored credentials or turns reconnection into a new pairing", async () => {
  const fixture = gateway({ paired: true });
  await fixture.boot();
  await fixture.emit(fixture.sockets[0], close(405));
  const pending = await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(pending.body.state, "reconnecting");
  await fixture.advance(pending.body.retryAfterMs);
  assert.equal(fixture.sockets.length, 2);
  assert.equal(fixture.registered(), true);
  assert.equal(fixture.clears(), 0);
  assert.equal(fixture.fsRemovals.length, 0);
});

test("loggedOut clears auth and waits for an explicit QR request when the prior connection was automatic", async () => {
  const fixture = gateway({ paired: true });
  await fixture.boot();
  await fixture.emit(fixture.sockets[0], close(401));
  assert.equal(fixture.clears(), 1);
  assert.equal(fixture.registered(), false);
  await fixture.advance(1000);
  assert.equal(fixture.sockets.length, 1);
  await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(fixture.sockets.length, 2);
  await fixture.emit(fixture.sockets[1], { qr: "SYNTHETIC_NEW_PAIRING" });
  assert.equal((await fixture.request("GET", "/api/whatsapp/qrcode")).status, 200);
});

test("loggedOut retains an explicit Connect intent and produces a fresh QR without another endless 202 request", async () => {
  const fixture = gateway({ paired: true });
  await fixture.request("GET", "/api/whatsapp/qrcode");
  await fixture.emit(fixture.sockets[0], close(401));
  await fixture.advance(1000);
  assert.equal(fixture.clears(), 1);
  assert.equal(fixture.sockets.length, 2);
  await fixture.emit(fixture.sockets[1], { qr: "SYNTHETIC_FRESH_QR" });
  const qr = await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(qr.status, 200);
  assert.ok(qr.body.qrCode);
});

test("open resets exponential retry backoff and clears the prior disconnect metadata", async () => {
  const fixture = gateway();
  await fixture.request("GET", "/api/whatsapp/qrcode");
  await fixture.emit(fixture.sockets[0], close(428));
  const firstDelay = (await fixture.request("GET", "/api/whatsapp/qrcode")).body.retryAfterMs;
  await fixture.advance(firstDelay);
  await fixture.emit(fixture.sockets[1], close(428));
  const secondDelay = (await fixture.request("GET", "/api/whatsapp/qrcode")).body.retryAfterMs;
  assert.ok(secondDelay > firstDelay);
  await fixture.advance(secondDelay);
  await fixture.emit(fixture.sockets[2], { connection: "open" });
  const connected = (await fixture.request("GET", "/api/whatsapp/status")).body;
  assert.equal(connected.reconnectAttempts, 0);
  assert.equal(connected.lastDisconnect, null);
  await fixture.emit(fixture.sockets[2], close(428));
  assert.equal((await fixture.request("GET", "/api/whatsapp/qrcode")).body.retryAfterMs, firstDelay);
});

test("explicit reset retains QR intent and discards a QR encoding or open event from the retired socket", async () => {
  const encoding = deferred();
  let encodings = 0;
  const fixture = gateway({ qrEncoder: async () => ++encodings === 1 ? encoding.promise : "data:image/png;base64,TkVX" });
  await fixture.request("GET", "/api/whatsapp/qrcode");
  const retired = fixture.sockets[0];
  await fixture.emit(retired, { qr: "PRIVATE_RETIRED_QR" });
  const reset = await fixture.request("POST", "/api/whatsapp/reset");
  assert.equal(reset.status, 200);
  assert.equal(reset.body.ok, true);
  assert.equal(fixture.clears(), 1);
  encoding.resolve("data:image/png;base64,T0xE"); await fixture.settle();
  await fixture.emit(retired, { connection: "open" });
  assert.equal((await fixture.request("GET", "/api/whatsapp/status")).body.ready, false);
  await fixture.advance(500);
  assert.equal(fixture.sockets.length, 2);
  await fixture.emit(fixture.sockets[1], { qr: "SYNTHETIC_CURRENT_QR" });
  const qr = await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(qr.status, 200);
  assert.equal(qr.body.qrCode, "data:image/png;base64,TkVX");
});

test("QR polling during awaited reset or loggedOut cleanup cannot reconnect with credentials that are being deleted", async () => {
  for (const operation of ["reset", "loggedOut"]) {
    const clearGate = deferred(), fixture = gateway({ paired: true, clearGate });
    await fixture.request("GET", "/api/whatsapp/qrcode");
    const resetting = operation === "reset" ? fixture.request("POST", "/api/whatsapp/reset")
      : fixture.emit(fixture.sockets[0], close(401));
    await fixture.settle();
    assert.equal(fixture.clears(), 1);
    for (let index = 0; index < 4; index++) assert.equal((await fixture.request("GET", "/api/whatsapp/qrcode")).status, 202);
    await fixture.advance(1000);
    assert.equal(fixture.sockets.length, 1, operation);
    assert.equal(fixture.authLoads(), 1, operation);
    clearGate.resolve();
    await resetting; await fixture.settle();
    await fixture.advance(operation === "reset" ? 500 : 1000);
    assert.equal(fixture.sockets.length, 2, operation);
    assert.equal(fixture.registered(), false);
  }
});

test("a delayed QR encoding cannot resurrect a socket after 405 or loggedOut has closed it", async () => {
  for (const statusCode of [405, 401]) {
    const encoding = deferred();
    const fixture = gateway({ qrEncoder: () => encoding.promise });
    await fixture.request("GET", "/api/whatsapp/qrcode");
    await fixture.emit(fixture.sockets[0], { qr: "PRIVATE_CLOSED_QR" });
    await fixture.emit(fixture.sockets[0], close(statusCode));
    encoding.resolve("data:image/png;base64,UkVUSVJFRA=="); await fixture.settle();
    const pending = await fixture.request("GET", "/api/whatsapp/qrcode");
    assert.equal(pending.status, 202, `${statusCode}: the closed socket's QR must not be served`);
    assert.equal(pending.body.qrCode, undefined);
  }
});

test("a QR encoding completed after open cannot turn a connected session back into a pairing response", async () => {
  const encoding = deferred(), fixture = gateway({ qrEncoder: () => encoding.promise });
  await fixture.request("GET", "/api/whatsapp/qrcode");
  const socket = fixture.sockets[0];
  await fixture.emit(socket, { qr: "PRIVATE_BEFORE_OPEN" });
  await fixture.emit(socket, { connection: "open" });
  encoding.resolve("data:image/png;base64,U1RBTEU="); await fixture.settle();
  const response = await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(response.status, 200);
  assert.equal(response.body.connected, true);
  assert.equal(response.body.ready, true);
  assert.equal(response.body.qrCode, undefined);
  assert.equal((await fixture.request("GET", "/api/whatsapp/status")).body.lastState, "open");
});

test("two QR encoders completed out of order publish only the newest QR", async () => {
  const first = deferred(), second = deferred();
  const fixture = gateway({ qrEncoder: (value) => value === "PRIVATE_FIRST" ? first.promise : second.promise });
  await fixture.request("GET", "/api/whatsapp/qrcode");
  await fixture.emit(fixture.sockets[0], { qr: "PRIVATE_FIRST" });
  await fixture.emit(fixture.sockets[0], { qr: "PRIVATE_SECOND" });
  second.resolve("data:image/png;base64,TkVXRVNU"); await fixture.settle();
  first.resolve("data:image/png;base64,T0xERVNU"); await fixture.settle();
  const response = await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(response.status, 200);
  assert.equal(response.body.qrCode, "data:image/png;base64,TkVXRVNU");
  assert.equal(fixture.sockets.length, 1);
  assert.equal(fixture.sockets[0].endCalls.length, 0);
});

test("reset during the first pending auth read clears the stored pairing before success and starts a fresh QR session", async () => {
  const authGate = deferred(), fixture = gateway({ paired: true, authGate });
  const boot = fixture.boot();
  await fixture.settle();
  assert.equal(fixture.authLoads(), 1);
  assert.equal(fixture.sockets.length, 0);
  const reset = fixture.request("POST", "/api/whatsapp/reset");
  await fixture.settle();
  assert.equal(fixture.authLoads(), 2, "Reset must acquire an auth store when the initial read has not installed clearAuthFn yet");
  assert.equal(fixture.clears(), 0);
  assert.equal(fixture.sockets.length, 0);
  authGate.resolve();
  const response = await reset;
  await boot; await fixture.settle();
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(fixture.clears(), 1);
  assert.equal(fixture.registered(), false);
  assert.ok(fixture.revokedAuthLoads.includes(1), "The obsolete initial auth load must be revoked instead of assigning socket state");
  assert.ok(fixture.revokedAuthLoads.includes(2), "The cleanup store cannot remain able to persist old auth");
  await fixture.advance(500);
  assert.equal(fixture.sockets.length, 1);
  assert.equal(fixture.sockets[0].options.auth.creds.registered, false);
  await fixture.emit(fixture.sockets[0], { qr: "SYNTHETIC_AFTER_EARLY_RESET" });
  const qr = await fixture.request("GET", "/api/whatsapp/qrcode");
  assert.equal(qr.status, 200);
  assert.ok(qr.body.qrCode);
  assert.equal((await fixture.request("GET", "/api/whatsapp/status")).body.hasSavedSession, false);
});
