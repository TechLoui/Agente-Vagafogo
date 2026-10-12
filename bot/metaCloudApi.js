const crypto = require("crypto");
const axios = require("axios");

const clean = (value, maximum = 500) => String(value ?? "").trim().slice(0, maximum);

const normalizePhone = (value) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("55") && (digits.length === 12 || digits.length === 13)) return digits;
  if (digits.length === 10 || digits.length === 11) return `55${digits}`;
  return digits;
};

const timingSafeEqualText = (left, right) => {
  const leftBuffer = Buffer.from(String(left || ""));
  const rightBuffer = Buffer.from(String(right || ""));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
};

const textFromInboundMessage = (message) => {
  if (!message || typeof message !== "object") return "";
  if (message.type === "text") return clean(message.text?.body, 4096);
  if (message.type === "button") return clean(message.button?.text || message.button?.payload, 4096);
  if (message.type === "interactive") {
    return clean(
      message.interactive?.button_reply?.title
      || message.interactive?.list_reply?.title
      || message.interactive?.button_reply?.id
      || message.interactive?.list_reply?.id,
      4096,
    );
  }
  if (message.type === "location") {
    const latitude = Number(message.location?.latitude);
    const longitude = Number(message.location?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return "[Localização recebida]";
    const description = clean(message.location?.name || message.location?.address, 500);
    return `[Localização recebida: ${latitude}, ${longitude}${description ? ` — ${description}` : ""}]`;
  }
  if (message.type === "contacts") return "[Contato recebido — conteúdo não armazenado]";
  if (message.type === "order") return "[Pedido recebido pelo WhatsApp]";
  return "";
};

const mediaMarker = (message) => {
  const type = clean(message?.type, 40).toLowerCase();
  if (type === "audio" || type === "voice") return "[Áudio recebido — conteúdo não armazenado]";
  if (type === "image") return clean(message?.image?.caption, 4096) || "[Imagem recebida — arquivo não armazenado]";
  if (type === "video") return clean(message?.video?.caption, 4096) || "[Vídeo recebido — arquivo não armazenado]";
  if (type === "document") return clean(message?.document?.caption, 4096) || "[Documento recebido — arquivo não armazenado]";
  if (type === "sticker") return "[Figurinha recebida — arquivo não armazenado]";
  return "";
};

const parseWebhookPayload = (payload) => {
  const inbound = [];
  const statuses = [];
  if (!payload || payload.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) {
    return { inbound, statuses };
  }

  for (const entry of payload.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field !== "messages") continue;
      const value = change?.value || {};
      const contactNames = new Map(
        (Array.isArray(value.contacts) ? value.contacts : []).map((contact) => [
          normalizePhone(contact?.wa_id),
          clean(contact?.profile?.name, 120),
        ]),
      );
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        const phone = normalizePhone(message?.from);
        const text = textFromInboundMessage(message);
        const marker = text ? "" : mediaMarker(message);
        if (!phone || (!text && !marker)) continue;
        inbound.push({
          id: clean(message?.id, 240),
          phone,
          name: contactNames.get(phone) || "",
          timestamp: Number(message?.timestamp || 0) * 1000 || Date.now(),
          type: clean(message?.type, 40) || "unknown",
          text,
          marker,
          contextMessageId: clean(message?.context?.id, 240),
        });
      }
      for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
        const state = clean(status?.status, 40).toLowerCase();
        const ack = state === "read" || state === "played" ? 4
          : state === "delivered" ? 3
            : state === "sent" ? 2
              : state === "failed" || state === "deleted" ? 0
                : 1;
        statuses.push({
          id: clean(status?.id, 240),
          recipientId: normalizePhone(status?.recipient_id),
          status: state || "unknown",
          ack,
          timestamp: Number(status?.timestamp || 0) * 1000 || Date.now(),
          billable: typeof status?.pricing?.billable === "boolean" ? status.pricing.billable : undefined,
          category: clean(status?.pricing?.category, 80) || undefined,
          pricingModel: clean(status?.pricing?.pricing_model, 80) || undefined,
          conversationId: clean(status?.conversation?.id, 240) || undefined,
          errors: (Array.isArray(status?.errors) ? status.errors : []).slice(0, 5).map((error) => ({
            code: clean(error?.code, 40),
            title: clean(error?.title, 240),
            message: clean(error?.message || error?.error_data?.details, 500),
          })),
        });
      }
    }
  }
  return { inbound, statuses };
};

const sanitizeTemplate = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const name = clean(value.name, 512).toLowerCase();
  if (!/^[a-z0-9_]+$/.test(name)) return null;
  const languageCode = clean(value.languageCode || value.language || "pt_BR", 20);
  const components = Array.isArray(value.components)
    ? value.components.slice(0, 12).map((component) => ({
      type: clean(component?.type, 20).toLowerCase(),
      ...((component?.sub_type || component?.subType) ? { sub_type: clean(component.sub_type || component.subType, 40).toLowerCase() } : {}),
      ...(component?.index !== undefined ? { index: String(component.index).slice(0, 10) } : {}),
      parameters: (Array.isArray(component?.parameters) ? component.parameters : []).slice(0, 20).map((parameter) => {
        const type = clean(parameter?.type, 20).toLowerCase();
        if (type === "image" && parameter?.image && typeof parameter.image === "object") {
          return { type, image: { ...(parameter.image.id ? { id: clean(parameter.image.id, 240) } : {}), ...(parameter.image.link ? { link: clean(parameter.image.link, 2000) } : {}) } };
        }
        if (type === "payload") return { type, payload: clean(parameter?.payload, 1000) };
        if (type === "currency" && parameter?.currency && typeof parameter.currency === "object") {
          return {
            type,
            currency: {
              fallback_value: clean(parameter.currency.fallback_value, 120),
              code: clean(parameter.currency.code, 3).toUpperCase(),
              amount_1000: Math.round(Number(parameter.currency.amount_1000) || 0),
            },
          };
        }
        if (type === "date_time" && parameter?.date_time && typeof parameter.date_time === "object") {
          return {
            type,
            date_time: { fallback_value: clean(parameter.date_time.fallback_value, 120) },
          };
        }
        return {
          type: type || "text",
          text: clean(parameter?.text, 4096),
          ...(parameter?.parameter_name ? { parameter_name: clean(parameter.parameter_name, 80) } : {}),
        };
      }),
    })).filter((component) => component.type && component.parameters.length)
    : [];
  return {
    name,
    languageCode,
    components,
    category: clean(value.category, 40).toLowerCase() || undefined,
    mediaHeader: value.mediaHeader === true,
  };
};

function createMetaCloudApi(options = {}) {
  const env = options.env || process.env;
  const http = options.http || axios;
  const provider = clean(env.WHATSAPP_PROVIDER || "baileys", 40).toLowerCase();
  const apiVersion = clean(env.META_GRAPH_API_VERSION, 20);
  const phoneNumberId = clean(env.META_WHATSAPP_PHONE_NUMBER_ID, 100);
  const businessAccountId = clean(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, 100);
  const accessToken = clean(env.META_WHATSAPP_ACCESS_TOKEN, 5000);
  const appSecret = clean(env.META_APP_SECRET, 5000);
  const verifyToken = clean(env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN, 500);
  const configuredPhone = normalizePhone(env.META_WHATSAPP_BUSINESS_PHONE || "5562992225471");
  const graphBase = apiVersion ? `https://graph.facebook.com/${apiVersion}` : "";
  const enabled = provider === "meta" || provider === "meta_cloud" || provider === "cloud_api";
  const missing = [
    ["META_GRAPH_API_VERSION", apiVersion],
    ["META_WHATSAPP_PHONE_NUMBER_ID", phoneNumberId],
    ["META_WHATSAPP_BUSINESS_ACCOUNT_ID", businessAccountId],
    ["META_WHATSAPP_ACCESS_TOKEN", accessToken],
    ["META_APP_SECRET", appSecret],
    ["META_WHATSAPP_WEBHOOK_VERIFY_TOKEN", verifyToken],
  ].filter(([, value]) => !value).map(([name]) => name);

  const requestConfig = (extra = {}) => ({
    timeout: 30_000,
    ...extra,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(extra.headers || {}),
    },
  });

  const assertConfigured = () => {
    if (!enabled) throw new Error("META_PROVIDER_NOT_ENABLED");
    if (missing.length) throw new Error(`META_CLOUD_NOT_CONFIGURED:${missing.join(",")}`);
  };

  const errorMessage = (error) => {
    const apiError = error?.response?.data?.error;
    const code = apiError?.code ? `META_${apiError.code}` : "META_API_ERROR";
    const detail = clean(apiError?.error_data?.details || apiError?.message || error?.message || error, 800);
    return `${code}${detail ? `: ${detail}` : ""}`;
  };

  const sendPayload = async (phone, payload) => {
    assertConfigured();
    const to = normalizePhone(phone);
    if (!to) throw new Error("META_INVALID_DESTINATION");
    try {
      const response = await http.post(
        `${graphBase}/${phoneNumberId}/messages`,
        { messaging_product: "whatsapp", recipient_type: "individual", to, ...payload },
        requestConfig({ headers: { "Content-Type": "application/json" } }),
      );
      const messageId = clean(response?.data?.messages?.[0]?.id, 240);
      if (!messageId) throw new Error("META_MESSAGE_ID_MISSING");
      return { ok: true, messageId, phone: to };
    } catch (error) {
      throw new Error(errorMessage(error));
    }
  };

  const uploadImage = async (dataUrl, filename = "vagafogo.jpg") => {
    assertConfigured();
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
    if (!match) throw new Error("META_INVALID_IMAGE_DATA");
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error("META_INVALID_IMAGE_SIZE");
    if (typeof FormData !== "function" || typeof Blob !== "function") throw new Error("META_MULTIPART_UNAVAILABLE");
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", match[1]);
    form.append("file", new Blob([buffer], { type: match[1] }), clean(filename, 120) || "vagafogo.jpg");
    try {
      const response = await http.post(
        `${graphBase}/${phoneNumberId}/media`,
        form,
        requestConfig(),
      );
      const id = clean(response?.data?.id, 240);
      if (!id) throw new Error("META_MEDIA_ID_MISSING");
      return id;
    } catch (error) {
      throw new Error(errorMessage(error));
    }
  };

  const sendText = async (phone, text) => sendPayload(phone, {
    type: "text",
    text: { preview_url: true, body: clean(text, 4096) },
  });

  const sendButtons = async (phone, text, buttons) => {
    const normalizedButtons = (Array.isArray(buttons) ? buttons : []).slice(0, 3).map((button, index) => ({
      type: "reply",
      reply: {
        id: clean(button?.id || `option_${index + 1}`, 256),
        title: clean(button?.title, 20),
      },
    })).filter((button) => button.reply.title);
    if (!normalizedButtons.length) return sendText(phone, text);
    return sendPayload(phone, {
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: clean(text, 1024) },
        action: { buttons: normalizedButtons },
      },
    });
  };

  const sendImage = async (phone, media, caption = "") => {
    const mediaId = await uploadImage(media?.dataUrl, media?.filename);
    return sendPayload(phone, {
      type: "image",
      image: { id: mediaId, ...(caption ? { caption: clean(caption, 1024) } : {}) },
    });
  };

  const sendTemplate = async (phone, input, media) => {
    const template = sanitizeTemplate(input);
    if (!template) throw new Error("META_TEMPLATE_INVALID");
    const components = template.components.map((component) => ({ ...component, parameters: [...component.parameters] }));
    if (media && template.mediaHeader) {
      const mediaId = await uploadImage(media?.dataUrl, media?.filename);
      const header = components.find((component) => component.type === "header");
      const parameter = { type: "image", image: { id: mediaId } };
      if (header) header.parameters = [parameter];
      else components.unshift({ type: "header", parameters: [parameter] });
    }
    const result = await sendPayload(phone, {
      type: "template",
      template: {
        name: template.name,
        language: { code: template.languageCode },
        ...(components.length ? { components } : {}),
      },
    });
    return { ...result, templateName: template.name, category: template.category };
  };

  const markRead = async (messageId, options = {}) => {
    if (!messageId || !enabled || missing.length) return false;
    try {
      await http.post(
        `${graphBase}/${phoneNumberId}/messages`,
        {
          messaging_product: "whatsapp",
          status: "read",
          message_id: messageId,
          ...(options.typing === true ? { typing_indicator: { type: "text" } } : {}),
        },
        requestConfig({ headers: { "Content-Type": "application/json" }, timeout: 10_000 }),
      );
      return true;
    } catch {
      return false;
    }
  };

  const listTemplates = async () => {
    assertConfigured();
    const response = await http.get(`${graphBase}/${businessAccountId}/message_templates`, requestConfig({
      params: { fields: "name,status,category,language,components,quality_score", limit: 250 },
    }));
    return (Array.isArray(response?.data?.data) ? response.data.data : []).map((template) => ({
      id: clean(template?.id, 120),
      name: clean(template?.name, 512),
      status: clean(template?.status, 40),
      category: clean(template?.category, 40),
      language: clean(template?.language, 20),
      components: Array.isArray(template?.components) ? template.components : [],
      qualityScore: template?.quality_score || null,
    }));
  };

  const probe = async () => {
    assertConfigured();
    try {
      const response = await http.get(`${graphBase}/${phoneNumberId}`, requestConfig({
        params: { fields: "display_phone_number,verified_name,quality_rating,code_verification_status,platform_type,throughput" },
        timeout: 15_000,
      }));
      return {
        ok: true,
        displayPhoneNumber: clean(response?.data?.display_phone_number, 80),
        verifiedName: clean(response?.data?.verified_name, 160),
        qualityRating: clean(response?.data?.quality_rating, 40),
        verificationStatus: clean(response?.data?.code_verification_status, 80),
        platformType: clean(response?.data?.platform_type, 80),
        throughput: response?.data?.throughput || null,
      };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  };

  const verifyWebhookQuery = (query) => (
    clean(query?.["hub.mode"], 40) === "subscribe"
    && Boolean(verifyToken)
    && timingSafeEqualText(query?.["hub.verify_token"], verifyToken)
  );

  const verifySignature = (rawBody, signatureHeader) => {
    if (!appSecret || !Buffer.isBuffer(rawBody)) return false;
    const expected = `sha256=${crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
    return timingSafeEqualText(expected, signatureHeader);
  };

  return {
    enabled,
    provider: enabled ? "meta_cloud" : "baileys",
    configured: enabled && missing.length === 0,
    missing,
    configuredPhone,
    phoneNumberId,
    businessAccountId,
    sendText,
    sendButtons,
    sendImage,
    sendTemplate,
    listTemplates,
    markRead,
    probe,
    verifyWebhookQuery,
    verifySignature,
    parseWebhook: parseWebhookPayload,
  };
}

module.exports = {
  createMetaCloudApi,
  normalizePhone,
  parseWebhookPayload,
  sanitizeTemplate,
  textFromInboundMessage,
};
