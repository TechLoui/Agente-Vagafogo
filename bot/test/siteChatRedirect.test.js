const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  buildSiteChatRedirectUrl,
  buildReservationUrl,
  recentChoiceKind,
  chooseWhatsAppDestination,
  buildChoiceMessage,
  buildSiteChatRedirectMessage,
  buildSelfServiceMessage,
  buildCallMessage,
  buildHumanHandoffMessage,
} = require("../siteChatRedirect");

test("leva o telefone do contato para o chat oficial do site", () => {
  const result = new URL(buildSiteChatRedirectUrl(
    "https://vagafogo.com.br/?atendimento=1&origem=whatsapp",
    "+55 (62) 99222-5471",
  ));
  assert.equal(result.origin, "https://vagafogo.com.br");
  assert.equal(result.searchParams.get("atendimento"), "1");
  assert.equal(result.searchParams.get("origem"), "whatsapp");
  assert.equal(result.searchParams.get("source_channel"), "whatsapp");
  assert.equal(result.searchParams.get("telefone"), "5562992225471");
});

test("preserva parametros configurados no endereco base", () => {
  const result = new URL(buildSiteChatRedirectUrl("https://vagafogo.com.br/?campanha=atendimento", "5562992225471"));
  assert.equal(result.searchParams.get("campanha"), "atendimento");
  assert.equal(result.searchParams.get("telefone"), "5562992225471");
});

test("pergunta a preferencia quando ainda nao esta clara", () => {
  assert.equal(chooseWhatsAppDestination([{ text: "Bom dia" }]), "choice");
  assert.match(buildChoiceMessage(), /Como você prefere seguir/);
  assert.match(buildChoiceMessage(), /das 08h às 17h/);
});

test("oferece duas formas de reservar quando o pedido ainda nao especifica como", () => {
  assert.equal(chooseWhatsAppDestination([{ text: "Quero fazer uma reserva" }]), "reservation_choice");
  assert.match(buildChoiceMessage("reservation_choice"), /Comigo, passo a passo/);
  assert.match(buildChoiceMessage("reservation_choice"), /Preenchendo você mesmo/);
});

test("interpreta as escolhas de acordo com a pergunta feita", () => {
  assert.equal(chooseWhatsAppDestination([{ text: "1" }], "choice"), "questions");
  assert.equal(chooseWhatsAppDestination([{ text: "2" }], "choice"), "assisted");
  assert.equal(chooseWhatsAppDestination([{ text: "3" }], "choice"), "self_service");
  assert.equal(chooseWhatsAppDestination([{ text: "1" }], "reservation_choice"), "assisted");
  assert.equal(chooseWhatsAppDestination([{ text: "2" }], "reservation_choice"), "self_service");
  assert.equal(chooseWhatsAppDestination([{ text: "2" }]), "choice");
});

test("mantem o menu ao trocar de opcao depois de receber um link", () => {
  const now = Date.now();
  const history = [
    { from: "bot", sourceId: "site-chat-choice:cliente:1", ts: now - 4 * 60 * 1000 },
    { from: "client", text: "1", ts: now - 3 * 60 * 1000 },
    { from: "bot", sourceId: "site-chat-questions:cliente:1", ts: now - 2 * 60 * 1000 },
    { from: "client", text: "2", ts: now - 60 * 1000 },
  ];
  assert.equal(recentChoiceKind(history, now), "choice");
  assert.equal(chooseWhatsAppDestination([{ text: "2" }], recentChoiceKind(history, now)), "assisted");
  assert.equal(chooseWhatsAppDestination([{ text: "3" }], recentChoiceKind(history, now)), "self_service");
  assert.equal(recentChoiceKind([...history, { from: "agent", text: "Vou ajudar", ts: now }], now), "");
  assert.equal(recentChoiceKind(history, now + 7 * 60 * 60 * 1000), "");
});

test("usa o menu de reserva mais recente, mesmo apos um link", () => {
  const now = Date.now();
  const history = [
    { from: "bot", sourceId: "site-chat-choice:cliente:1", ts: now - 10_000 },
    { from: "bot", sourceId: "site-chat-reservation_choice:cliente:2", ts: now - 5_000 },
    { from: "bot", sourceId: "site-chat-assisted:cliente:2", ts: now - 1_000 },
  ];
  assert.equal(recentChoiceKind(history, now), "reservation_choice");
  assert.equal(chooseWhatsAppDestination([{ text: "2" }], recentChoiceKind(history, now)), "self_service");
});

test("entende mensagens agrupadas e escolhas ditas naturalmente", () => {
  assert.equal(chooseWhatsAppDestination([{ text: "Quanto custa a trilha?" }, { text: "Tem fotos?" }]), "questions");
  assert.equal(chooseWhatsAppDestination([{ text: "Quero reservar com você" }]), "assisted");
  assert.equal(chooseWhatsAppDestination([{ text: "Prefiro preencher a reserva sozinho" }]), "self_service");
  assert.equal(chooseWhatsAppDestination([{ text: "Quero reservar pelo site" }]), "self_service");
  assert.equal(chooseWhatsAppDestination([{ text: "Quero preencher sozinho" }], "reservation_choice"), "self_service");
  assert.equal(chooseWhatsAppDestination([{ text: "Quero conversar com a Jatobá" }]), "questions");
  assert.equal(chooseWhatsAppDestination([{ text: "Aceita PIX?" }]), "questions");
  assert.equal(chooseWhatsAppDestination([{ text: "Minha reserva está confirmada?" }]), "questions");
});

test("pedido de chamada orienta diretamente sobre o horario", () => {
  assert.equal(chooseWhatsAppDestination([{ text: "Posso ligar para vocês?" }]), "call");
  assert.match(buildCallMessage(), /botão de chamada deste mesmo WhatsApp/);
  assert.match(buildCallMessage(), /das 08h às 17h/);
});

test("leva a reserva por conta propria para a pagina oficial com origem identificada", () => {
  const result = new URL(buildReservationUrl("https://vagafogo.com.br/?atendimento=1&origem=whatsapp"));
  assert.equal(result.pathname, "/reservar");
  assert.equal(result.searchParams.get("source_channel"), "whatsapp");
  const message = buildSelfServiceMessage(result.toString());
  assert.match(message, /página oficial/);
  assert.match(message, /das 08h às 17h/);
  assert.ok(message.includes(result.toString()));
});

test("orienta com gentileza para o chat do site e para a ligacao humana", () => {
  const url = buildSiteChatRedirectUrl("https://vagafogo.com.br/", "5562992225471");
  const message = buildSiteChatRedirectMessage(url, true);
  assert.match(message, /Eu sou a Jatobá/);
  assert.match(message, /chat do nosso site oficial/);
  assert.match(message, /Seu WhatsApp já estará preenchido/);
  assert.match(message, /ligar pelo botão de chamada deste mesmo WhatsApp/);
  assert.match(message, /das 08h às 17h/);
  assert.ok(message.indexOf(url) < message.indexOf("📞"));
});

test("reserva guiada explica que a Jatobá acompanha cada etapa", () => {
  const message = buildSiteChatRedirectMessage("https://vagafogo.com.br/?atendimento=1", true, "assisted");
  assert.match(message, /fazer sua reserva com você, uma etapa de cada vez/);
  assert.match(message, /das 08h às 17h/);
});

test("nao repete a apresentacao depois que o menu ja apresentou a Jatobá", () => {
  const message = buildSiteChatRedirectMessage("https://vagafogo.com.br/?atendimento=1", true, "assisted", true);
  assert.match(message, /acompanhar sua reserva, passo a passo/);
  assert.doesNotMatch(message, /Eu sou a Jatobá/);
});

test("nao promete telefone preenchido quando ele nao foi identificado", () => {
  const message = buildSiteChatRedirectMessage(buildSiteChatRedirectUrl("https://vagafogo.com.br/", ""), false);
  assert.doesNotMatch(message, /já estará preenchido/);
});

test("pedido de atendente orienta ligacao e mantem opcao de mensagem", () => {
  const url = buildSiteChatRedirectUrl("https://vagafogo.com.br/", "5562992225471");
  const message = buildHumanHandoffMessage(url);
  assert.match(message, /ligar pelo botão de chamada/);
  assert.match(message, /atendimento por chamada é das 08h às 17h/);
  assert.match(message, /sinalizei seu pedido para a equipe/);
  assert.match(message, /chat do site oficial/);
  assert.ok(message.includes(url));
});
