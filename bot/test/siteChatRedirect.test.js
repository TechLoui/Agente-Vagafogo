const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  buildSiteChatRedirectUrl,
  buildSiteChatRedirectMessage,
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
  assert.equal(result.searchParams.get("telefone"), "5562992225471");
});

test("preserva parametros configurados no endereco base", () => {
  const result = new URL(buildSiteChatRedirectUrl("https://vagafogo.com.br/?campanha=atendimento", "5562992225471"));
  assert.equal(result.searchParams.get("campanha"), "atendimento");
  assert.equal(result.searchParams.get("telefone"), "5562992225471");
});

test("orienta com gentileza para o chat do site e para a ligacao humana", () => {
  const url = buildSiteChatRedirectUrl("https://vagafogo.com.br/", "5562992225471");
  const message = buildSiteChatRedirectMessage(url, true);
  assert.match(message, /Eu sou a Jatobá/);
  assert.match(message, /chat do site oficial/);
  assert.match(message, /seu WhatsApp já estará preenchido/);
  assert.match(message, /ligar pelo botão de chamada deste mesmo WhatsApp/);
  assert.match(message, /atendimento por chamada é das 08h às 17h/);
  assert.ok(message.indexOf(url) < message.indexOf("📞"));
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
