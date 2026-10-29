const { shouldActivateHumanHandoff, serializeHumanHandoffs, buildHumanHandoffEvent,
  notifyHumanHandoffWithRetry } = require("./humanHandoffAlerts");

const OWNER_WHATSAPP_URL = "https://wa.me/5562991150376";
const OWNER_PHONE_ALIASES = new Set(["5562991150376", "556291150376"]);
const normalize = (value) => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function reportsUnansweredCall(text) {
  const value = normalize(text);
  if (!/\b(?:liguei|ligamos|ligando|ligar|ligacao|telefone|telefonema|telefonei|telefonando)\b/.test(value)) return false;
  if (/\bnao (?:(?:tentei|estou tentando|vou|quero|preciso) (?:te |lhe )?ligar|liguei|ligamos|telefonei)\b/.test(value)) return false;
  if (/\b(?:agora|ja|depois|mas) (?:ja )?(?:eu )?(?:consegui falar|conseguimos falar|falei|me atenderam|fui atendid[oa]|atendeu|atenderam)\b/.test(value)) return false;
  if (/\b(?:se|caso|quando) (?:eu )?(?:estiver|tentar|for|precisar|quiser|ligar)\b/.test(value)) return false;
  const actualAttempt = /\b(?:liguei|ligamos|telefonei|tentei|tentando|ligando)\b/.test(value);
  if (!actualAttempt && /^(?:se|caso|quando|e se|como|qual|posso|pode|o que)\b/.test(value)) return false;
  return /\b(?:nao (?:estao |esta |me )?atend\w*|ninguem (?:me )?atend\w*|sem atendimento|so chama|ocupado|caixa postal|nao (?:consigo|consegui|conseguimos) (?:falar|completar|contato)|nao completa)\b/.test(value);
}

function ownerCallContactMessage() {
  return "Como você não conseguiu atendimento por ligação, pode falar diretamente com o Uirá, dono da Fazenda, pelo WhatsApp:\n"
    + `${OWNER_WHATSAPP_URL}\n\nSeu relato fica registrado para a equipe acompanhar. 🌿`;
}

function createOwnerCallEscalator({ getMode, getControl, setMode, notify, sendRecorded, schedule }) {
  return serializeHumanHandoffs(async (jid, { phone, name, text, old = false }) => {
    if (OWNER_PHONE_ALIASES.has(String(phone || jid.split("@")[0]).replace(/\D/g, ""))) return false;
    if (old || !reportsUnansweredCall(text)) return false;
    if (!shouldActivateHumanHandoff(await getMode(jid), getControl(jid))) return false;
    const saved = await setMode(jid, "human", {
      phone, name, reason: "ligacao_nao_atendida", updatedBy: "bot_handoff", handoffPending: true,
    }, {
      automaticHumanHandoff: true,
      conversationStatus: { unread: 1, awaitingClientSince: null, inactivityStage: 0,
        inactivityLastSentAt: null, suspendedAt: null },
    });
    if (!saved) return false;
    const isCurrent = async () => {
      const mode = await getMode(jid);
      if (mode === "unavailable") throw new Error("CONTACT_CONTROLS_UNAVAILABLE");
      const control = getControl(jid);
      return shouldActivateHumanHandoff(mode, control)
        && Number(control?.handoffRequestedAt) === Number(saved.handoffRequestedAt);
    };
    const event = buildHumanHandoffEvent({
      phone, name, jid, reason: "ligacao_nao_atendida", summary: String(text).trim(),
      requestedAt: saved.handoffRequestedAt,
    });
    if (event) {
      event.sourceMessageId += ":owner";
      void notifyHumanHandoffWithRetry(event, { notify, isCurrent, ...(schedule ? { schedule } : {}) });
    }
    // The same persisted episode identifies both the owner alert and the single
    // customer notice. A retry/restart cannot send another notice for '...'.
    if (await isCurrent()) {
      const source = event?.sourceMessageId || `whatsapp-handoff:${jid}:${saved.handoffRequestedAt}:owner`;
      await sendRecorded(jid, ownerCallContactMessage(), "bot", `${source}:contact`);
    }
    return true;
  });
}

module.exports = { OWNER_WHATSAPP_URL, reportsUnansweredCall, ownerCallContactMessage, createOwnerCallEscalator };
