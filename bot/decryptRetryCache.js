// O Baileys apaga o contador ao atingir o limite de retentativas. Se o
// WhatsApp reenviar o mesmo ciphertext sem uma sessao Signal valida, isso
// reinicia a contagem indefinidamente. Mantemos o limite por mensagem ate o
// fim da janela; mensagens novas continuam tendo suas proprias tentativas.
function createDecryptRetryCache(ttlMs = 60 * 60 * 1000, maxEntries = 2000) {
  const entries = new Map();

  const prune = (now) => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      const now = Date.now();
      if (entries.size >= maxEntries) prune(now);
      entries.set(key, { value, expiresAt: now + ttlMs });
      return true;
    },
    // A unica chamada de del() do Baileys para este cache ocorre ao atingir
    // maxMsgRetryCount. Nao remover evita um novo ciclo para a mesma mensagem.
    del() {
      return 0;
    },
    clear() {
      entries.clear();
    },
  };
}

// Uma prekey ausente nao e reparada apagando a sessao do contato. O Baileys
// solicita reenvio; resetar a sessao aqui pode provocar ainda mais falhas.
const shouldResetSignalSession = (reason) =>
  !/no session record|invalid prekey id/i.test(String(reason || ""));

module.exports = { createDecryptRetryCache, shouldResetSignalSession };
