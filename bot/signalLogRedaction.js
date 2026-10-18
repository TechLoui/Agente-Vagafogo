// libsignal imprime objetos SessionEntry completos ao renegociar uma sessao.
// Eles contem chaves privadas efemeras e nao devem aparecer nos logs do Railway.
const SESSION_LOG_LABELS = new Set([
  "Closing session:",
  "Opening session:",
  "Session already closed",
  "Removing old closed session:",
]);

function installSignalLogRedaction(target = console) {
  const originals = {};
  for (const level of ["info", "warn"]) {
    const original = target[level];
    originals[level] = original;
    target[level] = function (...args) {
      const [label, session] = args;
      if (SESSION_LOG_LABELS.has(label)
          && session && typeof session === "object"
          && session.indexInfo && session._chains) {
        return original.call(this, label, "[dados da sessão omitidos]");
      }
      return original.apply(this, args);
    };
  }
  return () => {
    for (const level of Object.keys(originals)) target[level] = originals[level];
  };
}

module.exports = { installSignalLogRedaction };
