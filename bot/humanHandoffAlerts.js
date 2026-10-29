const EVENT_PATH = "/internal/agente/eventos/atendimento-humano";
const RETRY_DELAYS_MS = [15_000, 60_000];

function shouldActivateHumanHandoff(mode, control) {
  if (mode === "bot") return true;
  if (mode !== "human") return false;
  if (control?.updatedBy === "site_whatsapp_handoff") return true;
  const automatedPending = control?.handoffPending === true
    || (control?.handoffPending == null && control?.updatedBy === "bot_handoff");
  return automatedPending && ["bot_handoff", "client_activity"].includes(control?.updatedBy);
}

function serializeHumanHandoffs(activate) {
  const pending = new Map();
  return async (jid, ...args) => {
    const task = (pending.get(jid) || Promise.resolve()).catch(() => undefined)
      .then(() => activate(jid, ...args));
    pending.set(jid, task);
    try { return await task; } finally { if (pending.get(jid) === task) pending.delete(jid); }
  };
}

function handoffEpisodeTimestamp(control, now = Date.now()) {
  const previous = Number(control?.handoffRequestedAt) || 0;
  const pending = control?.mode === "human" && (control.handoffPending === true
    || (control.handoffPending == null && control.updatedBy === "bot_handoff"));
  if (pending && previous > 0) return previous;
  return Math.max(1, Number(now) || Date.now(), previous + 1);
}

function buildHumanHandoffEvent({ phone, name, jid, reason, summary, requestedAt }) {
  const digits = String(phone || "").replace(/\D/g, "");
  const timestamp = Number(requestedAt);
  if (!/^55\d{10,11}$/.test(digits) || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  return {
    telefone: digits,
    nome: String(name || "").trim().slice(0, 120),
    motivo: String(reason || "excecao_operacional").trim().slice(0, 80),
    resumo: String(summary || "Atendimento depende da equipe.").trim().slice(0, 600),
    jid: String(jid || "").trim().slice(0, 160),
    sessionId: `whatsapp_${digits}`,
    sourceMessageId: `whatsapp-handoff:${digits}:${timestamp}`,
  };
}

async function notifyHumanHandoffWithRetry(payload, dependencies, attempt = 0) {
  if (!payload?.sourceMessageId) return false;
  const { notify, isCurrent, schedule = setTimeout } = dependencies;
  let delivered = false;
  try {
    // A pending notification becomes obsolete when the team assumes the chat
    // or the customer is returned to the bot before a retry.
    if (isCurrent && !await isCurrent(payload)) return false;
    delivered = await notify(EVENT_PATH, payload) === true;
  } catch {
    // Connectivity/control-store failures use the same bounded retry path.
  }
  if (!delivered && attempt < RETRY_DELAYS_MS.length) {
    const timer = schedule(
      () => notifyHumanHandoffWithRetry(payload, dependencies, attempt + 1),
      RETRY_DELAYS_MS[attempt],
    );
    timer?.unref?.();
  }
  return delivered;
}

module.exports = { shouldActivateHumanHandoff, serializeHumanHandoffs, handoffEpisodeTimestamp, buildHumanHandoffEvent, notifyHumanHandoffWithRetry };
