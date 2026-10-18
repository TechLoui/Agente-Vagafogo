const { test } = require("node:test");
const assert = require("node:assert/strict");
const { installSignalLogRedaction } = require("../signalLogRedaction");

test("oculta o objeto Signal sem esconder os demais avisos", () => {
  const records = [];
  const logger = {
    info: (...args) => records.push(["info", ...args]),
    warn: (...args) => records.push(["warn", ...args]),
  };
  const originalInfo = logger.info;
  const originalWarn = logger.warn;
  const restore = installSignalLogRedaction(logger);
  const session = {
    indexInfo: { baseKey: Buffer.from("secret") },
    _chains: {},
    currentRatchet: { ephemeralKeyPair: { privKey: Buffer.from("secret") } },
  };
  logger.info("Closing session:", session);
  logger.warn("Session already closed", session);
  logger.warn("Closing open session in favor of incoming prekey bundle");
  assert.deepEqual(records[0], ["info", "Closing session:", "[dados da sessão omitidos]"]);
  assert.deepEqual(records[1], ["warn", "Session already closed", "[dados da sessão omitidos]"]);
  assert.deepEqual(records[2], ["warn", "Closing open session in favor of incoming prekey bundle"]);
  restore();
  assert.equal(logger.info, originalInfo);
  assert.equal(logger.warn, originalWarn);
});
