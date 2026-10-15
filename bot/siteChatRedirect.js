function buildSiteChatRedirectUrl(baseUrl, phone) {
  const normalizedPhone = String(phone || "").replace(/\D/g, "").slice(0, 15);
  try {
    const url = new URL(String(baseUrl || "https://vagafogo.com.br/?atendimento=1&origem=whatsapp"));
    url.searchParams.set("atendimento", "1");
    url.searchParams.set("origem", "whatsapp");
    if (normalizedPhone) url.searchParams.set("telefone", normalizedPhone);
    return url.toString();
  } catch {
    const separator = String(baseUrl || "").includes("?") ? "&" : "?";
    return `${baseUrl}${separator}atendimento=1&origem=whatsapp${normalizedPhone ? `&telefone=${normalizedPhone}` : ""}`;
  }
}

function buildSiteChatRedirectMessage(url, hasPhone) {
  return [
    "Olá! Eu sou a Jatobá, atendente da Fazenda Vagafogo. 🌿",
    "",
    "Para te atender com atenção e organizar sua reserva, nossa conversa acontece no chat do site oficial. Por lá você pode tirar dúvidas, ver fotos, consultar vagas e concluir sua reserva com segurança:",
    url,
    "",
    hasPhone
      ? "É só tocar no link: seu WhatsApp já estará preenchido, e eu vou te guiando uma etapa de cada vez. 💚"
      : "É só tocar no link: eu vou te guiando uma etapa de cada vez. 💚",
    "",
    "📞 Prefere falar com uma pessoa da equipe? Você pode ligar pelo botão de chamada deste mesmo WhatsApp. O atendimento por chamada é das 08h às 17h.",
  ].join("\n");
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

module.exports = { buildSiteChatRedirectUrl, buildSiteChatRedirectMessage, buildHumanHandoffMessage };
