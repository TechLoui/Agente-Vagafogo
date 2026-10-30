const OWNER_PHONES = new Set(["5562991150376", "556291150376"]);
const FAILURE_REPLY = "Não consegui confirmar o registro da sua decisão de remarcação agora. Envie a resposta novamente em instantes.";

function isOwnerReschedulingOperator(phone) {
  return OWNER_PHONES.has(String(phone || "").replace(/\D/g, ""));
}

function quotedDecisionMessageId(content) {
  if (!content || typeof content !== "object") return "";
  const entries = [content, ...Object.values(content)];
  for (const entry of entries) {
    const value = entry?.contextInfo?.stanzaId;
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 200);
  }
  return "";
}

function quotedDecisionRequestCode(content) {
  if (!content || typeof content !== "object") return "";
  for (const entry of [content, ...Object.values(content)]) {
    const quote = entry?.contextInfo?.quotedMessage;
    const text = typeof quote?.conversation === "string" ? quote.conversation : quote?.extendedTextMessage?.text;
    if (typeof text !== "string") continue;
    const heading = text.trim().split(/\r?\n/)[0].normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const match = heading.match(/^(?:🔁\s*)?Autorizar remarcacao\s*[—–:\-]\s*(PR[A-F0-9]{8})\s*$/i);
    if (match) return match[1].toUpperCase();
  }
  return "";
}

function looksLikeReschedulingDecision(text, quotedMessageId = "", quotedRequestCode = "") {
  const value = String(text || "").trim();
  return Boolean(quotedMessageId || quotedRequestCode) || /^[12](?:\s|[.,):\-]|$)/.test(value) || /\bPR[A-Z0-9_-]+\b/i.test(value);
}

async function loadPendingReschedulingContext(phone, sessionId, load) {
  const empty = { remarcacao_pendente: false };
  const digits = String(phone || "").replace(/\D/g, "");
  if (!/^55\d{10,11}$/.test(digits) || isOwnerReschedulingOperator(digits)) return empty;
  try {
    const result = await load({ sessionId, telefone: digits });
    if (!result?.contexto || typeof result.contexto !== "object" || Array.isArray(result.contexto)) return empty;
    if (result.pendente === true) return { remarcacao_pendente: true, remarcacao_contexto: result.contexto };
    if (result.pendente === false && ["aprovada", "negada", "exige_atendimento"].includes(result.contexto.status)
      && typeof result.contexto.resposta === "string" && result.contexto.resposta.trim()) {
      return { remarcacao_pendente: false, remarcacao_contexto: result.contexto };
    }
    return empty;
  } catch {
    // Context is advisory: an unavailable/new endpoint must not stop a FAQ reply.
    return empty;
  }
}

function createOwnerReschedulingDecisionHandler({ getMode, decide, sendRecorded }) {
  return async (jid, { phone, text, messageId, quotedMessageId, quotedRequestCode, old = false, fromMe = false }) => {
    if (!isOwnerReschedulingOperator(phone) || old || fromMe || !messageId || !String(text || "").trim()) return false;
    const quotedCode = /^PR[A-F0-9]{8}$/i.test(String(quotedRequestCode || "").trim())
      ? String(quotedRequestCode).trim().toUpperCase() : "";
    if (!looksLikeReschedulingDecision(text, quotedMessageId, quotedCode)) return false;
    const mode = await getMode(jid);
    if (mode === "blocked" || mode === "unavailable") return false;
    const sourceMessageId = String(messageId).trim().slice(0, 160);
    let reply;
    try {
      const result = await decide({
        telefoneOperador: String(phone).replace(/\D/g, ""),
        mensagem: String(text).trim().slice(0, 4096),
        sourceMessageId,
        ...(quotedMessageId ? { quotedMessageId: String(quotedMessageId).trim().slice(0, 200) } : {}),
        ...(quotedCode ? { quotedRequestCode: quotedCode } : {}),
      });
      if (!result || typeof result.handled !== "boolean") throw new Error("INVALID_OWNER_DECISION_RESPONSE");
      if (!result.handled) return false;
      reply = typeof result.resposta === "string" ? result.resposta.trim().slice(0, 4096) : "";
    } catch {
      // A lost HTTP response may follow an already committed decision. Do not
      // re-run the owner's answer through AI or claim that a change succeeded.
      reply = FAILURE_REPLY;
    }
    if (reply) {
      try {
        await sendRecorded(jid, reply, "bot", `rescheduling-owner-decision:${sourceMessageId}`);
      } catch {
        // Delivery failure must not turn a handled decision into another AI action.
      }
    }
    return true;
  };
}

module.exports = { isOwnerReschedulingOperator, quotedDecisionMessageId, quotedDecisionRequestCode, looksLikeReschedulingDecision,
  loadPendingReschedulingContext, createOwnerReschedulingDecisionHandler };
