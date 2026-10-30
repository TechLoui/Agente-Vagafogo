const { createHash } = require("crypto");

// O recibo do envio e a gravação no Chat são etapas distintas. Um recibo sent
// sempre repara a segunda etapa antes de responder sucesso, sem reenviar no WA.
function createRecordedOutbound({ conversations, idempotency, sendText, sendImage,
  normalizeIdentity = (value) => value, now = () => Date.now(), logger = console }) {
  const locks = new Map();
  let recovering = null;

  async function saveRecord(claim, record, result) {
    try {
      await conversations.addMessage(record.jid, { ...record, requireDurable: true });
    } catch (error) {
      logger.error("[outbound-chat] Gravação pendente:", error?.message || error);
      return { ...result, ok: false, error: "CHAT_RECORDING_PENDING", retryable: true };
    }
    // Se a confirmação do recibo falhar, a próxima varredura repete somente a
    // gravação idempotente do Chat. A mensagem já está durável neste ponto.
    await idempotency.markConversationRecorded(claim).catch((error) => {
      logger.error("[outbound-chat] Confirmação pendente:", error?.message || error);
    });
    return { ...result, ok: true, error: null };
  }

  async function send(remoteJid, text, from, requestId, aliasJids = [], identity = "", options = {}) {
    const normalizedRequestId = String(requestId || "").trim().slice(0, 160);
    const jids = [...new Set([remoteJid, ...aliasJids].filter(Boolean))];
    const stableIdentity = normalizeIdentity(identity) || normalizeIdentity(remoteJid) || remoteJid;
    const previous = locks.get(stableIdentity) || Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      const history = (await Promise.all(jids.map(async (jid) =>
        (await conversations.getMessages(jid)).map((message) => ({ ...message, jid }))
      ))).flat();
      const existing = history.find((message) => normalizedRequestId && message.sourceId === normalizedRequestId)
        || (!options.media && (from === "bot" || !normalizedRequestId) && history.find((message) =>
          ["agent", "bot"].includes(message.from)
          && !message.mediaType
          && Number(message.ts || 0) >= now() - idempotency.SEMANTIC_WINDOW_MS
          && String(message.text || "").trim() === String(text || "").trim()));
      const semanticText = options.media?.dataUrl
        ? `${text}\0media:${createHash("sha256").update(options.media.dataUrl).digest("hex")}` : text;
      const claim = await idempotency.claimOutbound({ requestId: normalizedRequestId, identity: stableIdentity, text: semanticText });
      if (!claim.claimed && !claim.duplicate) {
        return { ok: false, error: claim.error || "IDEMPOTENT_SEND_IN_PROGRESS",
          retryable: claim.error !== "IDEMPOTENCY_PAYLOAD_MISMATCH" };
      }
      const draft = {
        jid: remoteJid, from, text,
        sourceId: normalizedRequestId || `outbound:${claim.token || claim.receipt?.messageId}`,
        phone: options.phone || identity || "",
        ...(options.contactName ? { contactName: options.contactName } : {}),
        ...(options.dispatchKind ? { dispatchKind: options.dispatchKind } : {}),
        ...(options.media ? { mediaType: "image" } : {}),
      };
      if (claim.duplicate) {
        const record = claim.receipt?.record || (existing
          ? { ...existing, recordedAt: existing.ts, phone: options.phone || identity,
            ...(options.contactName ? { contactName: options.contactName } : {}) }
          : { ...draft, recordedAt: claim.receipt?.sentAt || now() });
        return saveRecord(claim, { ...record, whatsappMessageId: claim.receipt?.messageId || undefined }, {
          ok: true, error: null, messageId: claim.receipt?.messageId || null, duplicate: true,
        });
      }
      const sent = existing ? { ok: true, messageId: existing.whatsappMessageId || null }
        : options.media ? await sendImage(remoteJid, options.media, text) : await sendText(remoteJid, text);
      const record = existing
        ? { ...existing, recordedAt: existing.ts, phone: options.phone || identity,
          ...(options.contactName ? { contactName: options.contactName } : {}) }
        : { ...draft, recordedAt: now(), ...(sent.messageId ? { whatsappMessageId: sent.messageId } : {}) };
      let receiptSaved = true;
      await idempotency.finishOutbound(claim, sent, record).catch((error) => {
        receiptSaved = false;
        logger.error("[IDEMPOTENCY] Falha ao concluir envio:", error?.message || error);
      });
      if (!sent.ok) return sent;
      const saved = await saveRecord(claim, record, { ...sent, duplicate: Boolean(existing) });
      return saved.ok && !receiptSaved
        ? { ...saved, ok: false, error: "OUTBOUND_RECEIPT_PENDING", retryable: true } : saved;
    });
    locks.set(stableIdentity, operation);
    try { return await operation; }
    catch (error) {
      logger.error("[outbound-chat] Armazenamento indisponível:", error?.message || error);
      return { ok: false, error: "OUTBOUND_RECEIPTS_UNAVAILABLE", retryable: true };
    }
    finally { if (locks.get(stableIdentity) === operation) locks.delete(stableIdentity); }
  }

  async function recoverPending() {
    if (recovering) return recovering;
    recovering = (async () => {
      const pending = await idempotency.pendingConversationRecords();
      for (const claim of pending) {
        const record = claim.receipt.record;
        await saveRecord(claim, { ...record, whatsappMessageId: claim.receipt.messageId || undefined }, {
          ok: true, messageId: claim.receipt.messageId || null, duplicate: true,
        });
      }
      return pending.length;
    })().catch((error) => {
      logger.error("[outbound-chat] Falha ao recuperar disparos:", error?.message || error);
      return 0;
    }).finally(() => { recovering = null; });
    return recovering;
  }

  async function restoreHistory({ jid, text, requestId, phone, contactName, dispatchKind, messageId, sentAt }) {
    const claim = await idempotency.prepareConversationRestore({
      requestId, identity: normalizeIdentity(phone) || normalizeIdentity(jid) || jid, text, messageId, sentAt,
      record: { jid, from: "bot", text, phone,
        ...(contactName ? { contactName } : {}), ...(dispatchKind ? { dispatchKind } : {}) },
    });
    return saveRecord(claim, claim.receipt.record, { ok: true, duplicate: true, restored: true, messageId: claim.receipt.messageId });
  }
  return { send, recoverPending, restoreHistory };
}

module.exports = { createRecordedOutbound };
