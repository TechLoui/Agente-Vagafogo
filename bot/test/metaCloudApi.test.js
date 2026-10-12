const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createMetaCloudApi, parseWebhookPayload, sanitizeTemplate } = require("../metaCloudApi");

const configuredEnv = {
  WHATSAPP_PROVIDER: "meta",
  META_GRAPH_API_VERSION: "v99.0",
  META_WHATSAPP_PHONE_NUMBER_ID: "phone-id",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "waba-id",
  META_WHATSAPP_ACCESS_TOKEN: "token",
  META_APP_SECRET: "secret",
  META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-me",
  META_WHATSAPP_BUSINESS_PHONE: "5562992225471",
};

test("valida challenge e assinatura do webhook", () => {
  const api = createMetaCloudApi({ env: configuredEnv });
  assert.equal(api.verifyWebhookQuery({ "hub.mode": "subscribe", "hub.verify_token": "verify-me" }), true);
  assert.equal(api.verifyWebhookQuery({ "hub.mode": "subscribe", "hub.verify_token": "wrong" }), false);
  const body = Buffer.from('{"object":"whatsapp_business_account"}');
  const signature = `sha256=${crypto.createHmac("sha256", "secret").update(body).digest("hex")}`;
  assert.equal(api.verifySignature(body, signature), true);
  assert.equal(api.verifySignature(body, "sha256=invalid"), false);
});

test("interpreta mensagens e estados oficiais sem armazenar mídia", () => {
  const parsed = parseWebhookPayload({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: {
      contacts: [{ wa_id: "5562999991111", profile: { name: "Ana" } }],
      messages: [
        { id: "wamid.1", from: "5562999991111", timestamp: "1791817200", type: "text", text: { body: "Bom dia" } },
        { id: "wamid.2", from: "5562999991111", timestamp: "1791817201", type: "audio", audio: { id: "media" } },
      ],
      statuses: [{ id: "wamid.out", recipient_id: "5562999991111", status: "delivered", timestamp: "1791817202", pricing: { billable: true, category: "utility", pricing_model: "PMP" } }],
    } }] }],
  });
  assert.equal(parsed.inbound.length, 2);
  assert.deepEqual(parsed.inbound[0], {
    id: "wamid.1",
    phone: "5562999991111",
    name: "Ana",
    timestamp: 1791817200000,
    type: "text",
    text: "Bom dia",
    marker: "",
    contextMessageId: "",
  });
  assert.equal(parsed.inbound[1].marker, "[Áudio recebido — conteúdo não armazenado]");
  assert.equal(parsed.statuses[0].ack, 3);
  assert.equal(parsed.statuses[0].billable, true);
  assert.equal(parsed.statuses[0].category, "utility");
});

test("normaliza modelo oficial e remove campos arbitrários", () => {
  assert.equal(sanitizeTemplate({ name: "Nome Inválido" }), null);
  assert.deepEqual(sanitizeTemplate({
    name: "reserva_confirmada_v1",
    languageCode: "pt_BR",
    category: "UTILITY",
    components: [{ type: "BODY", parameters: [{ type: "text", text: "Ana", ignored: "x" }] }],
  }), {
    name: "reserva_confirmada_v1",
    languageCode: "pt_BR",
    category: "utility",
    mediaHeader: false,
    components: [{ type: "body", parameters: [{ type: "text", text: "Ana" }] }],
  });
});

test("marca como lida e ativa digitacao pela API oficial", async () => {
  let captured;
  const api = createMetaCloudApi({
    env: configuredEnv,
    http: {
      post: async (url, body) => {
        captured = { url, body };
        return { data: { success: true } };
      },
    },
  });
  assert.equal(await api.markRead("wamid.inbound", { typing: true }), true);
  assert.equal(captured.url, "https://graph.facebook.com/v99.0/phone-id/messages");
  assert.deepEqual(captured.body, {
    messaging_product: "whatsapp",
    status: "read",
    message_id: "wamid.inbound",
    typing_indicator: { type: "text" },
  });
});
