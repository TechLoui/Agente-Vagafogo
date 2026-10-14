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

module.exports = { buildSiteChatRedirectUrl };
