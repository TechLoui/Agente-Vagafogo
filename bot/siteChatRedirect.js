function buildSiteChatRedirectUrl(baseUrl, phone) {
  const normalizedPhone = String(phone || "").replace(/\D/g, "").slice(0, 15);
  try {
    const url = new URL(String(baseUrl || "https://vagafogo.com.br/?atendimento=1&origem=whatsapp"));
    url.searchParams.set("atendimento", "1");
    url.searchParams.set("origem", "whatsapp");
    url.searchParams.set("source_channel", "whatsapp");
    if (normalizedPhone) url.searchParams.set("telefone", normalizedPhone);
    return url.toString();
  } catch {
    const separator = String(baseUrl || "").includes("?") ? "&" : "?";
    return `${baseUrl}${separator}atendimento=1&origem=whatsapp&source_channel=whatsapp${normalizedPhone ? `&telefone=${normalizedPhone}` : ""}`;
  }
}

function buildReservationUrl(baseUrl) {
  try {
    const url = new URL("/reservar", String(baseUrl || "https://vagafogo.com.br"));
    url.searchParams.set("source_channel", "whatsapp");
    return url.toString();
  } catch {
    return "https://vagafogo.com.br/reservar?source_channel=whatsapp";
  }
}

function normalizeChoice(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function recentChoiceKind(messages, currentTime = Date.now()) {
  const cutoff = currentTime - 6 * 60 * 60 * 1000;
  for (let index = (messages?.length || 0) - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.from === "agent") return "";
    if (message?.from !== "bot") continue;
    if (Number(message.ts || 0) < cutoff) return "";
    const sourceId = String(message.sourceId || "");
    if (sourceId.startsWith("site-chat-reservation_choice:")) return "reservation_choice";
    if (sourceId.startsWith("site-chat-choice:")) return "choice";
    if (!sourceId.startsWith("site-chat-")) return "";
  }
  return "";
}

function chooseWhatsAppDestination(messages, awaitingChoice = "") {
  const text = normalizeChoice(Array.isArray(messages)
    ? messages.map((message) => typeof message === "string" ? message : message?.text || "").join(" ")
    : messages);
  if (/\b(quero|gostaria|preciso|posso|pode|prefiro|vou)\b.{0,35}\b(ligar|telefonar|ligacao|chamada|chamar por voz)\b/.test(text) || /^me (liga|ligue|liguem)\b/.test(text)) return "call";
  if (awaitingChoice === "reservation_choice") {
    if (/^(?:opcao )?1$/.test(text)) return "assisted";
    if (/^(?:opcao )?2$/.test(text)) return "self_service";
  } else if (awaitingChoice === "choice") {
    if (/^(?:opcao )?1$/.test(text)) return "questions";
    if (/^(?:opcao )?2$/.test(text)) return "assisted";
    if (/^(?:opcao )?3$/.test(text)) return "self_service";
  }

  const reservation = /\b(reserv\w*|agend\w*|compr\w*|ingress\w*|finaliz\w*|pag\w*)\b/.test(text);
  const selfService = /\b(preench\w*|formular\w*|sozinh\w*|eu mesm\w*|por conta propri\w*|sem ajuda)\b/.test(text);
  const assisted = /\b(com (voce|vc|a jatoba)|pelo whatsapp|por aqui|com ajuda|me ajud\w*|me gui\w*|assistente|chat)\b/.test(text);
  if (/\b(minha reserva|ja reservei|ja fiz (uma )?reserva|reserva confirmad\w*|alterar|cancelar|remarcar)\b/.test(text)) return "questions";
  if ((reservation || awaitingChoice) && (selfService || (/\b(pelo site|no site)\b/.test(text) && !assisted))) return "self_service";
  if ((reservation || awaitingChoice) && assisted) return "assisted";
  if (/\b(falar|conversar)\b.{0,30}\b(jatoba|assistente|bot)\b/.test(text)) return "questions";
  if (/\b(como|quanto|qual|tem|aceita|posso|pode)\b.{0,65}\b(pix|cartao|pagamento|valor|preco|reserva)\b/.test(text)) return "questions";
  if (reservation) return "reservation_choice";
  if (/\b(duvid\w*|informac\w*|quanto|valor\w*|prec\w*|horari\w*|abert\w*|funcion\w*|trilha|brunch|foto\w*|disponib\w*|enderec\w*|localiz\w*|pet\w*|cartao|pix)\b/.test(text)) return "questions";
  return "choice";
}

function buildChoiceMessage(kind = "choice") {
  if (kind === "reservation_choice") {
    return [
      "Claro, vou te ajudar com a reserva. 🌿",
      "",
      "Como você prefere fazer?",
      "",
      "1. Comigo, passo a passo, pelo chat do site",
      "2. Preenchendo você mesmo na página de reservas",
      "",
      "É só me responder com 1 ou 2. 💚",
      "",
      "📞 Para falar com uma pessoa da equipe, você pode ligar por este WhatsApp das 08h às 17h.",
    ].join("\n");
  }
  return [
    "Olá! Eu sou a Jatobá, atendente da Fazenda Vagafogo. 🌿",
    "",
    "Como você prefere seguir?",
    "",
    "1. Tirar dúvidas comigo sobre as experiências",
    "2. Fazer a reserva comigo, passo a passo",
    "3. Preencher sua reserva no site, no seu ritmo",
    "",
    "É só me responder com o número da opção. 💚",
    "",
    "📞 Se preferir falar com uma pessoa da equipe, pode ligar por este WhatsApp das 08h às 17h.",
  ].join("\n");
}

function buildSiteChatRedirectMessage(url, hasPhone, purpose = "questions", alreadyIntroduced = false) {
  const introduction = purpose === "assisted"
    ? alreadyIntroduced
      ? "Claro! 🌿 Posso acompanhar sua reserva, passo a passo, pelo chat do nosso site oficial. Por lá, escolhemos a experiência, conferimos as vagas e concluímos com segurança:"
      : "Claro! Eu sou a Jatobá, da Fazenda Vagafogo. 🌿 Posso fazer sua reserva com você, uma etapa de cada vez, pelo chat do nosso site oficial. Por lá conseguimos escolher a experiência, conferir as vagas e concluir a reserva com segurança:"
    : alreadyIntroduced
      ? "Claro! 🌿 Posso tirar suas dúvidas, mostrar fotos e ajudar você a escolher a melhor experiência pelo chat do nosso site oficial:"
      : "Claro! Eu sou a Jatobá, atendente da Fazenda Vagafogo. 🌿 Posso tirar suas dúvidas, mostrar fotos e ajudar você a escolher a melhor experiência pelo chat do nosso site oficial:";
  return [
    introduction,
    url,
    "",
    hasPhone
      ? "É só tocar no link. Seu WhatsApp já estará preenchido e seguimos de onde você preferir. 💚"
      : "É só tocar no link e conversar comigo por lá. 💚",
    "",
    "📞 Prefere falar com uma pessoa da equipe? Você pode ligar pelo botão de chamada deste mesmo WhatsApp, das 08h às 17h.",
  ].join("\n");
}

function buildSelfServiceMessage(url) {
  return [
    "Perfeito! Se prefere fazer a reserva no seu ritmo, é só preencher os dados na página oficial da Fazenda Vagafogo: 🌿",
    url,
    "",
    "Você escolhe a experiência, a data e os participantes por lá. Antes de pagar, poderá conferir tudo com calma. 💚",
    "",
    "Se quiser minha ajuda durante o caminho, é só me avisar. Para falar com uma pessoa da equipe, pode ligar por este WhatsApp das 08h às 17h. 📞",
  ].join("\n");
}

function buildCallMessage() {
  return "Claro! Para falar com uma pessoa da nossa equipe por voz, é só tocar no botão de chamada deste mesmo WhatsApp. Atendemos ligações das 08h às 17h. 📞";
}

function buildHumanHandoffMessage(url) {
  return [
    "Claro! Se preferir falar com uma pessoa da equipe, pode ligar pelo botão de chamada aqui neste WhatsApp. O atendimento por chamada é das 08h às 17h. 📞",
    "",
    "Também sinalizei seu pedido para a equipe. Se preferir continuar por mensagem, ela poderá responder por aqui quando estiver disponível.",
    "",
    "Para dúvidas e reservas com a Jatobá, o atendimento acontece no chat do site oficial: 🌿",
    url,
  ].join("\n");
}

module.exports = {
  buildSiteChatRedirectUrl,
  buildReservationUrl,
  recentChoiceKind,
  chooseWhatsAppDestination,
  buildChoiceMessage,
  buildSiteChatRedirectMessage,
  buildSelfServiceMessage,
  buildCallMessage,
  buildHumanHandoffMessage,
};
