function normalizeLifecycleText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " <link> ")
    .replace(/[^a-z0-9<>]+/g, " ")
    .trim();
}

function shouldAwaitClient(reply) {
  const raw = String(reply || "");
  // URLs de checkout contem "?" nos query params. Isso nao transforma uma
  // mensagem informativa em pergunta nem deve armar retomada automatica.
  const rawWithoutUrls = raw.replace(/https?:\/\/\S+/g, " ");
  const normalized = normalizeLifecycleText(raw);
  return /\?/.test(rawWithoutUrls)
    || /\b(quer|prefere|me diga|me conte|me informe|me confirme|responda|para prosseguir)\b/.test(normalized)
    || /\bpode me (dizer|informar|confirmar|passar|enviar)\b/.test(normalized)
    || /\b(aguardo|fico no aguardo|continuar|prosseguir)\b/.test(normalized);
}

function isCustomerDeferringDecision(value) {
  const raw = String(value || "");
  const normalized = normalizeLifecycleText(raw);
  if (!normalized || raw.includes("?")) return false;
  return /\b(vou|vamos) (decidir|pensar|avaliar|ver|conversar|alinhar)( depois| primeiro| com\b| e\b|$)/.test(normalized)
    || /\bdepois (eu )?(volto|retorno|decido|vejo|confirmo|chamo|falo)\b/.test(normalized)
    || /\b(se|caso) (eu |a gente )?for\b/.test(normalized)
    || /\bqualquer coisa (eu )?(chamo|aviso|retorno|falo)\b/.test(normalized)
    || /\b(entro|entrarei) em contato\b/.test(normalized)
    || /\bnao (vou|quero|consigo) (reservar|fechar|decidir) (agora|hoje)\b/.test(normalized)
    || /\b(deixa|deixamos|vou deixar) para (depois|outro dia)\b/.test(normalized);
}

function isCustomerReferringToCompletedVisit(value) {
  const raw = String(value || "");
  const normalized = normalizeLifecycleText(raw);
  if (!normalized || raw.includes("?")) return false;
  if (/\bja fui (ao|no) site\b/.test(normalized)) return false;
  return /\b(mas )?ja fui( la| nessa (visita|experiencia)| na fazenda)?\b/.test(normalized)
    || /\b(essa|a) reserva (ja )?(passou|e antiga|foi realizada)\b/.test(normalized)
    || /\b(visita|reserva) ja (aconteceu|foi realizada|foi utilizada)\b/.test(normalized);
}

module.exports = {
  isCustomerDeferringDecision,
  isCustomerReferringToCompletedVisit,
  normalizeLifecycleText,
  shouldAwaitClient,
};
