const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildSiteChatRedirectUrl } = require("../siteChatRedirect");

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
