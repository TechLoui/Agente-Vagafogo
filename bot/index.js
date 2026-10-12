const express = require("express");
const cors = require("cors");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const qrcode = require("qrcode");
const qrcodeTerminal = require("qrcode-terminal");
const pino = require("pino");
const sharp = require("sharp");
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  proto,
} = require("@whiskeysockets/baileys");
const admin = require("firebase-admin");
const { firebaseEnabled, useFirestoreAuthState, initFirebase } = require("./firebaseAuthState");
const conv = require("./conversationsStore");
const outboundIdempotency = require("./outboundIdempotencyStore");
const contactControlStore = require("./contactControlStore");
const { createMetaCloudApi } = require("./metaCloudApi");
const {
  humanAutoReturnDeadline,
  isCustomerDeferringDecision,
  isCustomerReferringToCompletedVisit,
  nextInactivityStage,
  normalizeLifecycleText,
  shouldSendInactivityMessage,
  shouldAutoReturnHuman,
  shouldAwaitClient,
} = require("./conversationLifecycle");

require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json({
  limit: "8mb",
  verify: (req, _res, buffer) => {
    // A Meta assina os bytes exatos recebidos. Guardar somente o buffer cru
    // permite validar o webhook sem persistir o conteúdo da conversa.
    req.rawBody = Buffer.from(buffer);
  },
}));

function stripQuotes(value) {
  if (typeof value !== "string") return "";
  let v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  return v.trim();
}

function envFlag(name, defaultValue) {
  const raw = stripQuotes(process.env[name] || "");
  if (!raw) return defaultValue;
  const v = raw.toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(v)) return true;
  if (["0", "false", "no", "n", "off"].includes(v)) return false;
  return defaultValue;
}

function envNumber(name, defaultValue) {
  const raw = stripQuotes(process.env[name] || "");
  // Number("") === 0 (nao NaN): sem essa guarda, toda env var NAO DEFINIDA
  // virava 0 em vez de cair no default -- derrubava REPLY_DEBOUNCE_MS,
  // demais temporizadores silenciosamente quando nao configurados no Railway.
  if (!raw) return defaultValue;
  const n = Number(raw);
  return Number.isFinite(n) ? n : defaultValue;
}

// Marcador de build: sem isso nao da para saber, olhando so o /status, qual
// versao do codigo esta realmente rodando no Railway. Suba junto com a mudanca.
const BUILD = "2026-10-12.1-meta-cloud-provider";
const STARTED_AT = new Date().toISOString();
const metaCloud = createMetaCloudApi();
const IS_META_CLOUD = metaCloud.enabled;

const PORT = envNumber("PORT", 8080);
const BACKEND_URL = stripQuotes(process.env.BACKEND_URL || "");
const MAIN_BACKEND_URL = stripQuotes(process.env.MAIN_BACKEND_URL || "").replace(/\/+$/, "");
// Deve ficar ACIMA do pior caso do backend: DEEPSEEK_TIMEOUT_S (default 30s)
// vezes ate 3 tentativas (retry em erro de conexao/resposta cortada por
// tokens) = ate ~90s. Sem essa folga o bot desiste e manda "erro" antes do
// backend sequer terminar de tentar.
const BACKEND_TIMEOUT_MS = envNumber("BACKEND_TIMEOUT_MS", 100000);
// O gateway do WhatsApp permanece sempre ativo, mas o backend da IA pode
// dormir no Railway. Um health-check barato o acorda antes do /ask e evita que
// o primeiro cliente receba o 502 transitório do cold start.
const BACKEND_WAKE_AFTER_MS = envNumber("BACKEND_WAKE_AFTER_MS", 8 * 60 * 1000);
const BACKEND_WAKE_TIMEOUT_MS = envNumber("BACKEND_WAKE_TIMEOUT_MS", 15_000);
const BACKEND_WAKE_ATTEMPTS = Math.max(1, Math.min(5, envNumber("BACKEND_WAKE_ATTEMPTS", 3)));
const LOG_INCOMING = envFlag("LOG_INCOMING", true);
const LOG_LIFECYCLE = envFlag("LOG_LIFECYCLE", true);
const LOG_IGNORED = envFlag("LOG_IGNORED", false);
// Imprime o QR em ASCII no console (desligado por padrao para nao poluir os logs do Railway).
const LOG_QR_TERMINAL = envFlag("LOG_QR_TERMINAL", false);
const ALLOW_GROUPS = envFlag("ALLOW_GROUPS", false);
const ALLOW_FROM_ME = envFlag("ALLOW_FROM_ME", false);
const AUTH_DIR = stripQuotes(process.env.AUTH_DIR || ".baileys_auth") || ".baileys_auth";
const AUTH_COLLECTION = stripQuotes(process.env.AUTH_COLLECTION || "atom_whatsapp_auth") || "atom_whatsapp_auth";
// Quando 1: guarda a sessao do WhatsApp em DISCO (AUTH_DIR, idealmente um volume
// do Railway) em vez do Firestore. Para de escrever no Firestore a cada mensagem
// e deixa o bot conectar mesmo se o Firestore estiver indisponivel.
const AUTH_ON_DISK = envFlag("AUTH_ON_DISK", false);
// Config ajustavel pelo painel (tempo de resposta / digitacao), no Firestore.
const CONFIG_COLLECTION = stripQuotes(process.env.CONFIG_COLLECTION || "atom_chatbot") || "atom_chatbot";
const CONFIG_DOC = stripQuotes(process.env.CONFIG_DOC || "config") || "config";

// Atendimento humano: o modo e persistido no Firestore e pode ser assumido ou
// devolvido pelo painel. Handoffs sem atividade retornam ao bot no prazo
// configurado; qualquer mensagem do cliente ou do atendente reinicia o prazo.
// Janela de seguranca: um fromMe que chega logo apos o bot enviar para o MESMO
// contato e o eco da propria mensagem do bot (corrida de evento do Baileys),
// nao um atendente humano. Evita o bot "assumir" as proprias respostas.
const BOT_ECHO_GRACE_MS = envNumber("BOT_ECHO_GRACE_MS", 8000);
// So trata como atendimento humano uma mensagem fromMe "ao vivo". Mensagens
// antigas re-sincronizadas pelo WhatsApp (historico, ao reabrir o celular)
// NAO devem disparar takeover em outros contatos.
const TAKEOVER_FRESH_MS = envNumber("TAKEOVER_FRESH_SECONDS", 90) * 1000;
// Áudios não são baixados nem transcritos. O aviso é fixo para garantir que
// a coleta de reserva continue por texto ou pela página oficial.
const AUDIO_NOTICE_TEXT =
  "Para manter seus dados de reserva corretos, este atendimento automático recebe as informações por texto. Por favor, escreva sua dúvida ou continue pela página oficial:\n\nhttps://vagafogo.com.br/reservar";
const AUDIO_NOTICE_COOLDOWN_MS = envNumber("AUDIO_NOTICE_COOLDOWN_MS", 10 * 60 * 1000);
// Janela de agrupamento: o bot espera o cliente terminar de digitar (X ms apos a
// ULTIMA mensagem) e responde TUDO de uma vez. Sem isso, 3 mensagens seguidas
// viravam 3 respostas separadas (flood sem sentido).
const REPLY_DEBOUNCE_MS = envNumber("REPLY_DEBOUNCE_MS", 12000);
// Idade maxima para o bot AINDA responder. Toda mensagem e registrada na inbox,
// mas uma que ficou horas parada na fila do WhatsApp nao deve gerar resposta
// automatica agora -- responder um lote atrasado de uma vez e pior que o bug.
// Isto substitui o filtro por tipo de upsert ("notify"/"append"), que era
// errado: uma mensagem RECEM-ENVIADA tambem chega como "append" quando existe
// fila acumulada, e era descartada em silencio, sem nem aparecer no log.
const REPLY_MAX_AGE_MS = envNumber("REPLY_MAX_AGE_SECONDS", 300) * 1000;

// Acompanhamento leve de inatividade. Uma unica varredura atende todos os
// contatos; nao criamos timers por conversa, evitando o consumo e os
// travamentos da implementacao antiga. Os marcos ficam no documento efemero e
// sobrevivem a um redeploy enquanto o historico de sete dias existir.
const INACTIVITY_ENABLED = envFlag("INACTIVITY_FOLLOWUP_ENABLED", true);
const INACTIVITY_FIRST_MS = Math.max(5 * 60 * 1000, envNumber("INACTIVITY_FIRST_MINUTES", 30) * 60 * 1000);
const INACTIVITY_SECOND_MS = Math.max(INACTIVITY_FIRST_MS + 5 * 60 * 1000, envNumber("INACTIVITY_SECOND_MINUTES", 75) * 60 * 1000);
const INACTIVITY_SUSPEND_MS = Math.max(INACTIVITY_SECOND_MS + 5 * 60 * 1000, envNumber("INACTIVITY_SUSPEND_MINUTES", 120) * 60 * 1000);
const INACTIVITY_SWEEP_MS = Math.max(30_000, envNumber("INACTIVITY_SWEEP_SECONDS", 60) * 1000);
const INACTIVITY_MESSAGES = {
  1: "Oi! 🌿 Passando só para saber se você ainda gostaria de continuar. Quando puder, é só me responder — as informações que você já enviou continuam salvas, e retomamos de onde paramos.",
  2: "Oi! 🌿 Passando só para saber se você ainda gostaria de continuar. Quando puder, é só me responder — as informações que você já enviou continuam salvas, e retomamos de onde paramos.",
  3: "O atendimento foi suspenso internamente por inatividade.",
};

const LEGACY_INACTIVITY_REMINDERS = new Set([
  "Oi! So passando para saber se voce gostaria de continuar. Posso seguir de onde paramos e ajudar com sua duvida ou reserva. 🌿",
  "Oi! Só passando para saber se você gostaria de continuar. Posso seguir de onde paramos e ajudar com sua dúvida ou reserva. 🌿",
  "Ainda estou por aqui. Se quiser prosseguir, e so me responder; as informacoes que voce ja enviou continuam neste atendimento.",
  "Ainda estou por aqui. Se quiser prosseguir, é só me responder; as informações que você já enviou continuam neste atendimento.",
].map((text) => normalizeLifecycleText(text)));
const LEGACY_AUDIO_NOTICES = new Set([
  "Para manter seus dados de reserva corretos, este atendimento automatico recebe as informacoes por texto. Por favor, escreva sua duvida ou continue pela pagina oficial: https://vagafogo.com.br/reservar",
].map((text) => normalizeLifecycleText(text)));

function inactivityReminderText(configuredText) {
  const text = String(configuredText || "").trim();
  if (!text || LEGACY_INACTIVITY_REMINDERS.has(normalizeLifecycleText(text))) {
    return INACTIVITY_MESSAGES[2];
  }
  return text;
}

function resolvedAudioNoticeText(configuredText) {
  const text = String(configuredText || "").trim();
  if (!text || LEGACY_AUDIO_NOTICES.has(normalizeLifecycleText(text))) {
    return AUDIO_NOTICE_TEXT;
  }
  return text;
}

// ----- Autenticacao das rotas do painel -----
const REQUIRE_AUTH = envFlag("REQUIRE_AUTH", false);
const INTERNAL_API_TOKEN = stripQuotes(process.env.INTERNAL_API_TOKEN || "");

// Exige um ID token valido do Firebase (rotas do painel).
async function requireUser(req, res, next) {
  if (!REQUIRE_AUTH) return next();
  try {
    const h = req.headers.authorization || "";
    if (!h.toLowerCase().startsWith("bearer ")) {
      return res.status(401).json({ error: "Nao autenticado" });
    }
    initFirebase();
    await admin.auth().verifyIdToken(h.slice(7).trim());
    return next();
  } catch {
    return res.status(401).json({ error: "Token invalido" });
  }
}

// Exige o segredo interno (chamadas vindas do backend, ex.: enviar mensagem).
function requireService(req, res, next) {
  if (!INTERNAL_API_TOKEN) {
    return res.status(503).json({ error: "INTERNAL_API_TOKEN nao configurado" });
  }
  const t = req.headers["x-internal-token"];
  if (t === INTERNAL_API_TOKEN) return next();
  return res.status(401).json({ error: "Nao autorizado" });
}

// Rotas consumidas tanto pelo painel antigo quanto pelo backend principal.
function requireUserOrService(req, res, next) {
  if (!REQUIRE_AUTH) return next();
  const token = req.headers["x-internal-token"];
  if (INTERNAL_API_TOKEN && token === INTERNAL_API_TOKEN) return next();
  return requireUser(req, res, next);
}

const axiosClient = axios.create({ timeout: BACKEND_TIMEOUT_MS });

async function notifyMainBackend(pathname, payload) {
  if (!MAIN_BACKEND_URL || !INTERNAL_API_TOKEN) return false;
  try {
    await axios.post(`${MAIN_BACKEND_URL}${pathname}`, payload, {
      headers: { "X-Internal-Token": INTERNAL_API_TOKEN },
      timeout: 10000,
    });
    return true;
  } catch (error) {
    if (LOG_LIFECYCLE) console.warn("[INTEGRACAO] Evento nao entregue ao Vagafogo:", error?.message || error);
    return false;
  }
}

let sock = null;
let startInFlight = null;
// Clears the persisted WhatsApp session (Firestore docs or local-disk folder).
let clearAuthFn = null;
// Apaga SO as sessoes Signal (preserva creds -> nao precisa reescanear o QR).
let clearSessionsFn = null;
// Lista os ids de sessao Signal guardados (para invalidar via keys.set(null)).
let listSessionIdsFn = null;
// Congela o auth state do socket anterior (ver comentario em firebaseAuthState).
let revokeAuthFn = null;
// Store de chaves JA ENTREGUE ao socket (com cache). Precisa ser este objeto ao
// invalidar sessao: escrever direto no Firestore deixaria o cache servindo o
// registro velho e a recuperacao nao aconteceria.
let authKeys = null;
// Cada socket recebe uma geracao. Handlers de sockets antigos viram no-op, para
// um socket morto nao mexer em estado global (nem agendar reconexao) por cima
// do socket atual.
let socketGeneration = 0;
// So conecta/gera QR quando ja existe sessao salva OU quando o painel pede o QR.
// Evita ficar gerando QR (e gastando memoria/log) sem ninguem ter clicado em conectar.
let qrRequested = false;

// Reconexao com backoff exponencial (evita marteladas que o WhatsApp pode throttlar).
let reconnectAttempts = 0;
let reconnectTimer = null;

function scheduleReconnect() {
  if (IS_META_CLOUD) return;
  if (reconnectTimer) return;
  const delay = Math.min(60000, 2000 * Math.pow(2, Math.min(reconnectAttempts, 5)));
  reconnectAttempts += 1;
  if (LOG_LIFECYCLE) console.log(`[WA] Reconectando em ${Math.round(delay / 1000)}s (tentativa ${reconnectAttempts}).`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void startWhatsApp();
  }, delay);
}

function resetReconnect() {
  reconnectAttempts = 0;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

// Estado de handover por contato: remoteJid -> { paused, lastActivityAt }
const contacts = new Map();
// O modo e persistente, mas nao contem conversa: bot | human | blocked.
const contactModes = new Map();
let contactModesLoaded = false;
let contactModesLoading = null;
let contactModesLoadError = null;
let contactModesRetryAt = 0;
// Ids de mensagens que NOS enviamos, para distinguir bot x atendente humano.
const botSentIds = new Set();
const botMessageStatuses = new Map();
const messageStatusWaiters = new Map();

async function ensureContactModesLoaded() {
  if (contactModesLoaded) return;
  if (contactModesLoadError && Date.now() < contactModesRetryAt) throw contactModesLoadError;
  if (!contactModesLoading) {
    contactModesLoading = contactControlStore.loadAll().then((items) => {
      for (const item of items) {
        if (item?.jid && ["bot", "human", "blocked"].includes(item.mode)) {
          contactModes.set(item.jid, item);
        }
      }
      contactModesLoaded = true;
      contactModesLoadError = null;
    }).catch((error) => {
      contactModesLoadError = error instanceof Error ? error : new Error(String(error));
      contactModesRetryAt = Date.now() + 30_000;
      throw contactModesLoadError;
    }).finally(() => {
      contactModesLoading = null;
    });
  }
  await contactModesLoading;
}

async function getContactMode(jid) {
  try {
    await ensureContactModesLoaded();
  } catch {
    // Falha fechada: se nao podemos conferir a lista persistente de bloqueios,
    // nenhuma mensagem automatica ou manual sai do gateway.
    return "unavailable";
  }
  return contactModes.get(jid)?.mode || "bot";
}

async function setContactMode(jid, mode, extra = {}) {
  await ensureContactModesLoaded();
  let saved;
  if (mode === "bot") {
    await contactControlStore.remove(jid);
    contactModes.delete(jid);
    saved = { jid, mode, updatedAt: Date.now() };
  } else {
    const current = contactModes.get(jid) || {};
    const mergedExtra = { ...current, ...extra };
    if (mode === "human") {
      const config = await getBotConfig();
      const timeoutMinutes = Math.max(1, Math.min(1440, Number(config.humanHandoffAutoReturnMinutes || 20)));
      mergedExtra.autoReturnAt = Number.isFinite(Number(extra.autoReturnAt)) && Number(extra.autoReturnAt) > 0
        ? Number(extra.autoReturnAt)
        : Date.now() + timeoutMinutes * 60 * 1000;
    } else {
      mergedExtra.autoReturnAt = null;
    }
    saved = await contactControlStore.save(jid, mode, mergedExtra);
    contactModes.set(jid, saved);
  }
  const phone = normalizeRealPhone(extra.phone);
  const name = normalizeContactName(extra.name);
  await conv.setStatus(jid, mode, {
    lastActivityAt: Date.now(),
    ...(phone ? { phone } : {}),
    ...(name ? { name } : {}),
  });
  if (mode !== "bot") {
    const pending = pendingReplies.get(jid);
    if (pending?.timer) clearTimeout(pending.timer);
    pendingReplies.delete(jid);
  }
  return saved;
}

async function refreshHumanAutoReturn(jid, extra = {}) {
  await ensureContactModesLoaded();
  const current = contactModes.get(jid);
  if (current?.mode !== "human") return false;
  await setContactMode(jid, "human", {
    ...current,
    ...extra,
    autoReturnAt: null,
  });
  return true;
}

let humanAutoReturnSweepRunning = false;
async function notifyAutomaticBotReturnWithRetry(payload, attempt = 0) {
  const delivered = await notifyMainBackend("/internal/agente/eventos/retorno-bot", payload);
  if (delivered || attempt >= 2) return delivered;
  const timer = setTimeout(
    () => void notifyAutomaticBotReturnWithRetry(payload, attempt + 1),
    attempt === 0 ? 15_000 : 60_000,
  );
  timer.unref?.();
  return false;
}

async function processHumanAutoReturns() {
  if (humanAutoReturnSweepRunning) return;
  humanAutoReturnSweepRunning = true;
  try {
    await ensureContactModesLoaded();
    const config = await getBotConfig();
    const timeoutMinutes = Math.max(1, Math.min(1440, Number(config.humanHandoffAutoReturnMinutes || 20)));
    const now = Date.now();
    for (const [jid, snapshot] of [...contactModes.entries()]) {
      if (!shouldAutoReturnHuman(snapshot, now, timeoutMinutes)) continue;
      const current = contactModes.get(jid);
      if (!current || current.mode !== "human") continue;
      if (humanAutoReturnDeadline(current, timeoutMinutes) !== humanAutoReturnDeadline(snapshot, timeoutMinutes)) continue;
      const phone = normalizeRealPhone(current.phone) || knownPhones.get(jid) || phoneFromJid(jid) || "";
      const name = normalizeContactName(current.name) || knownNames.get(jid) || null;
      await setContactMode(jid, "bot", { phone, name, updatedBy: "auto_return" });
      if (phone) {
        void notifyAutomaticBotReturnWithRetry({
          telefone: phone,
          nome: name || undefined,
          motivo: current.reason || "atendimento_humano",
        });
      }
      if (LOG_LIFECYCLE) console.log("[HANDOFF] Contato devolvido automaticamente ao bot:", jid);
    }
  } catch (error) {
    console.error("[HANDOFF] Falha ao processar retornos automaticos:", error?.message || error);
  } finally {
    humanAutoReturnSweepRunning = false;
  }
}

function getContact(jid) {
  let c = contacts.get(jid);
  if (!c) {
    c = { paused: false, lastActivityAt: 0, lastBotSendAt: 0 };
    contacts.set(jid, c);
  }
  return c;
}

function markActivity(jid, when) {
  getContact(jid).lastActivityAt = when || Date.now();
}

function rememberBotSentId(id) {
  if (!id) return;
  botSentIds.add(id);
  if (botSentIds.size > 500) {
    const first = botSentIds.values().next().value;
    botSentIds.delete(first);
  }
}

function rememberMessageStatus(id, status) {
  if (!id || !Number.isFinite(Number(status))) return;
  const numericStatus = Number(status);
  botMessageStatuses.set(id, numericStatus);
  if (botMessageStatuses.size > 500) {
    const first = botMessageStatuses.keys().next().value;
    botMessageStatuses.delete(first);
  }
  const waiter = messageStatusWaiters.get(id);
  if (waiter && (numericStatus === 0 || numericStatus >= waiter.minimum)) {
    clearTimeout(waiter.timer);
    messageStatusWaiters.delete(id);
    waiter.resolve(numericStatus);
  }
}

function waitForMessageStatus(id, minimum = 2, timeoutMs = 8_000) {
  if (!id) return Promise.resolve(null);
  const current = botMessageStatuses.get(id);
  if (current === 0 || current >= minimum) return Promise.resolve(current);
  return new Promise((resolve) => {
    const previous = messageStatusWaiters.get(id);
    if (previous) {
      clearTimeout(previous.timer);
      previous.resolve(null);
    }
    const timer = setTimeout(() => {
      messageStatusWaiters.delete(id);
      resolve(null);
    }, timeoutMs);
    messageStatusWaiters.set(id, { minimum, resolve, timer });
  });
}

let qrCodeBase64 = "";
let connected = false;
let ready = false;
let lastMessageAt = null;
let lastMessageFrom = null;
let lastError = null;
let lastState = null;
let lastStateAt = null;
let connectedNumber = null;
let connectedWid = null;
let lastEventAt = null;
let lastEventFrom = null;
let lastEventType = null;
let lastEventFromMe = null;
let lastReplyAt = null;
let lastReplyTo = null;
let lastReplyPreview = null;
let lastReplyError = null;
let lastMediaDelivery = null;
let lastWebhookAt = null;
let lastWebhookStatus = null;
let metaProfile = null;
let lastMetaProbeAt = null;

const recentMessageIds = new Set();
function seenMessageId(id) {
  if (!id) return false;
  if (recentMessageIds.has(id)) return true;
  recentMessageIds.add(id);
  if (recentMessageIds.size > 300) {
    const first = recentMessageIds.values().next().value;
    recentMessageIds.delete(first);
  }
  return false;
}

const recentCallIds = new Set();
function seenCallId(id) {
  if (!id) return false;
  if (recentCallIds.has(id)) return true;
  recentCallIds.add(id);
  if (recentCallIds.size > 200) {
    const first = recentCallIds.values().next().value;
    recentCallIds.delete(first);
  }
  return false;
}

// Identidade real conhecida por JID. O numero de um @lid e anonimo e nunca
// pode ser tratado como telefone; aguardamos o mapeamento PN do WhatsApp.
const knownPhones = new Map();
const knownNames = new Map();

function normalizeRealPhone(value) {
  const raw = String(value || "").split("@")[0].split(":")[0].replace(/\D/g, "");
  return raw.length >= 10 && raw.length <= 15 ? raw : null;
}

function normalizeContactName(value) {
  const name = String(value || "").replace(/\s+/g, " ").trim().slice(0, 120);
  if (name.length < 2 || /^\+?[\d\s().-]+$/.test(name)) return null;
  if (/^(contato|cliente|usuario|usuário|whatsapp|sem nome)$/i.test(name)) return null;
  const key = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const ownName = String(sock?.user?.name || sock?.user?.verifiedName || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  // O pushName de mensagens fromMe pertence a conta da Fazenda, nao ao
  // destinatario. Ele nunca pode substituir o nome real de um cliente.
  if (key === "fazenda vagafogo" || key === "vagafogo" || (ownName && key === ownName)) return null;
  return name;
}

function phoneFromJid(jid) {
  return String(jid || "").endsWith("@s.whatsapp.net") ? normalizeRealPhone(jid) : null;
}

function rememberIdentity(keys, phoneValue, nameValue) {
  const phone = normalizeRealPhone(phoneValue);
  const name = normalizeContactName(nameValue);
  for (const key of [...new Set((keys || []).filter(Boolean).map(String))]) {
    if (phone) knownPhones.set(key, phone);
    if (name) knownNames.set(key, name);
    void conv.getConversation(key).then((active) => {
      if (active) return conv.updateMeta(key, { ...(phone ? { phone } : {}), ...(name ? { name } : {}) });
      return undefined;
    });
  }
}

function rememberContact(contact) {
  if (!contact) return;
  const keys = [contact.id, contact.lid, contact.jid].filter(Boolean);
  const phone = phoneFromJid(contact.jid) || phoneFromJid(contact.id);
  const name = contact.name || contact.notify || contact.verifiedName;
  rememberIdentity(keys, phone, name);
}

// Puxa a foto de perfil do cliente (throttle) para a sessao efemera.
const photoFetchAt = new Map();
async function maybeFetchPhoto(jid) {
  // A Cloud API não fornece a foto de perfil do cliente. Mantemos esta etapa
  // somente no fallback Baileys e nunca tentamos contornar essa limitação.
  if (IS_META_CLOUD || !sock || !jid) return;
  const now = Date.now();
  if (now - (photoFetchAt.get(jid) || 0) < 6 * 3600 * 1000) return;
  photoFetchAt.set(jid, now);
  let url = null;
  try {
    url = await sock.profilePictureUrl(jid, "image");
  } catch {
    url = null; // sem foto ou privacidade
  }
  await conv.updateMeta(jid, { photo: url, photoAt: now });
}

// Numero de telefone real do contato. Para @lid (LinkedID) o JID NAO e o numero,
// entao tentamos o campo de telefone que o Baileys anexa.
function realPhone(jid, msg) {
  const candidates = [
    phoneFromJid(jid),
    phoneFromJid(msg?.key?.senderPn),
    phoneFromJid(msg?.key?.participantPn),
    phoneFromJid(msg?.key?.peerRecipientPn),
    knownPhones.get(jid),
  ];
  return candidates.find(Boolean) || null;
}

function phoneIdentityKey(value) {
  const phone = normalizeRealPhone(value);
  if (!phone) return null;
  // O mesmo celular brasileiro pode aparecer com ou sem o nono digito em
  // fontes antigas. A identidade abaixo serve apenas para localizar aliases;
  // o envio continua usando o numero real mais recente da sessao do WhatsApp.
  if (phone.startsWith("55") && phone.length === 13 && phone[4] === "9") {
    return `${phone.slice(0, 4)}${phone.slice(5)}`;
  }
  return phone;
}

function conversationPhone(item) {
  return normalizeRealPhone(item?.phone)
    || knownPhones.get(item?.jid)
    || phoneFromJid(item?.jid);
}

function samePhoneIdentity(left, right) {
  const leftKey = phoneIdentityKey(left);
  return Boolean(leftKey && leftKey === phoneIdentityKey(right));
}

function bestConversationJid(items, fallbackJid) {
  const sorted = [...items].sort((a, b) => {
    const lidDifference = Number(String(b?.jid || "").endsWith("@lid"))
      - Number(String(a?.jid || "").endsWith("@lid"));
    if (lidDifference) return lidDifference;
    return Number(b?.lastMessageAt || b?.updatedAt || 0) - Number(a?.lastMessageAt || a?.updatedAt || 0);
  });
  return sorted[0]?.jid || fallbackJid;
}

async function resolveOutboundContact(rawPhone) {
  const phone = normalizeRealPhone(rawPhone);
  const fallbackJid = `${phone || String(rawPhone || "").replace(/\D/g, "")}@s.whatsapp.net`;
  const conversations = await conv.listConversations();
  const matches = conversations.filter((item) => samePhoneIdentity(conversationPhone(item), phone));
  const discoveredJids = [];
  if (sock && phone) {
    try {
      const results = await sock.onWhatsApp(fallbackJid);
      for (const result of results || []) {
        for (const candidate of [result?.jid, result?.lid]) {
          const jid = String(candidate || "").trim();
          if (jid.includes("@")) discoveredJids.push(jid);
        }
      }
      rememberIdentity(discoveredJids, phone, null);
    } catch (error) {
      if (LOG_LIFECYCLE) console.warn("[IDENTITY] Nao foi possivel resolver PN/LID:", error?.message || error);
    }
  }
  try {
    await ensureContactModesLoaded();
  } catch {
    return { jid: fallbackJid, aliases: [fallbackJid], blocked: false, controlsUnavailable: true };
  }
  const controls = [...contactModes.values()].filter((item) =>
    samePhoneIdentity(item?.phone || knownPhones.get(item?.jid) || phoneFromJid(item?.jid), phone)
  );
  const controlCandidates = controls.map((item) => ({
    jid: item.jid,
    lastMessageAt: item.updatedAt,
  }));
  const discoveredCandidates = discoveredJids.map((jid) => ({ jid, lastMessageAt: 0 }));
  const jid = bestConversationJid([...matches, ...controlCandidates, ...discoveredCandidates], fallbackJid);
  const aliases = [...new Set([jid, fallbackJid, ...discoveredJids, ...matches.map((item) => item.jid), ...controls.map((item) => item.jid)])];
  const blocked = controls.some((item) => item.mode === "blocked");
  rememberIdentity(aliases, phone, null);
  return { jid, aliases, blocked, controlsUnavailable: false };
}

async function reconcileConversationAliases(items) {
  const groups = new Map();
  for (const item of items) {
    const key = phoneIdentityKey(conversationPhone(item));
    if (!key) continue;
    const group = groups.get(key) || [];
    group.push(item);
    groups.set(key, group);
  }
  let changed = false;
  for (const group of groups.values()) {
    if (group.length < 2 || !group.some((item) => String(item.jid || "").endsWith("@lid"))) continue;
    const targetJid = bestConversationJid(group);
    for (const source of group) {
      if (source.jid === targetJid) continue;
      changed = await conv.merge(source.jid, targetJid) || changed;
    }
  }
  return changed;
}

function cloudPhoneForJid(remoteJid) {
  return normalizeRealPhone(knownPhones.get(remoteJid))
    || phoneFromJid(remoteJid)
    || normalizeRealPhone(remoteJid);
}

function rememberSuccessfulCloudSend(remoteJid, text, sent) {
  const messageId = sent?.messageId || null;
  rememberBotSentId(messageId);
  markActivity(remoteJid);
  lastReplyAt = new Date().toISOString();
  lastReplyTo = remoteJid;
  lastReplyPreview = String(text || "").replace(/\s+/g, " ").slice(0, 160);
  lastReplyError = null;
  return { ok: true, error: null, messageId };
}

async function prepareMobileCompatibleImage(buffer, mimeType, filename) {
  const originalMime = String(mimeType || "").toLowerCase();
  const image = sharp(buffer, { failOn: "error", limitInputPixels: 40_000_000 }).rotate();
  let output = buffer;
  let outputMime = originalMime;
  let outputFilename = String(filename || "vagafogo.jpg").slice(0, 120);

  // WEBP funciona no WhatsApp Web, mas algumas versoes do aplicativo movel
  // nao sincronizam a midia corretamente. Fotos JPEG tambem sao reencodadas
  // para remover perfis de cor/metadados incompatíveis. PNG fica preservado
  // para nao reduzir a nitidez do QR Code PIX.
  if (originalMime === "image/webp" || originalMime === "image/jpeg") {
    output = await image
      .flatten({ background: "#ffffff" })
      .resize({ width: 1_920, height: 1_920, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 86, progressive: false, chromaSubsampling: "4:2:0" })
      .toBuffer();
    outputMime = "image/jpeg";
    outputFilename = outputFilename.replace(/\.(webp|png|jpe?g)$/i, "") + ".jpg";
  }

  if (!output.length || output.length > 5 * 1024 * 1024) throw new Error("INVALID_IMAGE_SIZE_AFTER_NORMALIZATION");
  const metadata = await sharp(output, { failOn: "error", limitInputPixels: 40_000_000 }).metadata();
  const jpegThumbnail = await sharp(output, { failOn: "error", limitInputPixels: 40_000_000 })
    .rotate()
    .flatten({ background: "#ffffff" })
    .resize({ width: 96, height: 96, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 62, progressive: false })
    .toBuffer();
  return {
    buffer: output,
    mimeType: outputMime,
    filename: outputFilename,
    width: Number(metadata.width || 0) || undefined,
    height: Number(metadata.height || 0) || undefined,
    jpegThumbnail,
  };
}

async function safeSendImage(remoteJid, media, caption) {
  const mode = await getContactMode(remoteJid);
  if (mode === "blocked" || mode === "unavailable") {
    return { ok: false, error: mode === "blocked" ? "CONTACT_BLOCKED" : "CONTACT_CONTROLS_UNAVAILABLE" };
  }
  if (IS_META_CLOUD) {
    if (!ready || !metaCloud.configured) return { ok: false, error: "META_CLOUD_NOT_READY" };
    const phone = cloudPhoneForJid(remoteJid);
    if (!phone) return { ok: false, error: "META_INVALID_DESTINATION" };
    try {
      getContact(remoteJid).lastBotSendAt = Date.now();
      const sent = await metaCloud.sendImage(phone, media, caption);
      const result = rememberSuccessfulCloudSend(remoteJid, caption || "[Imagem enviada]", sent);
      lastMediaDelivery = {
        messageId: result.messageId,
        at: new Date().toISOString(),
        mimeType: String(media?.dataUrl || "").match(/^data:([^;]+)/)?.[1] || "image",
        status: 2,
        serverAcknowledged: true,
        deliveredToDevice: false,
        provider: "meta_cloud",
        error: null,
      };
      return { ...result, serverAcknowledged: true, deliveredToDevice: false };
    } catch (error) {
      const message = error?.message || String(error);
      lastError = `sendImage failed: ${message}`;
      lastMediaDelivery = { messageId: null, at: new Date().toISOString(), status: 0, provider: "meta_cloud", error: message };
      return { ok: false, error: message };
    }
  }
  if (!sock || !ready) return { ok: false, error: "WhatsApp nao conectado" };
  const dataUrl = String(media?.dataUrl || "");
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return { ok: false, error: "INVALID_IMAGE_DATA" };
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > 5 * 1024 * 1024) return { ok: false, error: "INVALID_IMAGE_SIZE" };
  try {
    const compatible = await prepareMobileCompatibleImage(
      buffer,
      match[1],
      String(media?.filename || "vagafogo.jpg"),
    );
    getContact(remoteJid).lastBotSendAt = Date.now();
    const sent = await sock.sendMessage(remoteJid, {
      image: compatible.buffer,
      mimetype: compatible.mimeType,
      fileName: compatible.filename,
      caption: String(caption || "").slice(0, 4096),
      width: compatible.width,
      height: compatible.height,
      jpegThumbnail: compatible.jpegThumbnail,
    }, { timeoutMs: 25_000 });
    const messageId = sent?.key?.id || null;
    rememberBotSentId(messageId);
    // Evita empilhar tres uploads antes de o servidor confirmar o primeiro.
    // Status 2 e o ACK do servidor; status 3 confirma chegada ao aparelho.
    const ack = await waitForMessageStatus(messageId, 2, 8_000);
    if (ack === 0) {
      lastMediaDelivery = { messageId, at: new Date().toISOString(), mimeType: compatible.mimeType, status: 0, error: "IMAGE_REJECTED_BY_WHATSAPP" };
      return { ok: false, error: "IMAGE_REJECTED_BY_WHATSAPP", messageId };
    }
    markActivity(remoteJid);
    lastMediaDelivery = {
      messageId,
      at: new Date().toISOString(),
      mimeType: compatible.mimeType,
      status: ack,
      serverAcknowledged: ack !== null && ack >= 2,
      deliveredToDevice: ack !== null && ack >= 3,
      error: null,
    };
    return {
      ok: true,
      error: null,
      messageId,
      serverAcknowledged: ack !== null && ack >= 2,
      deliveredToDevice: ack !== null && ack >= 3,
      normalizedMimeType: compatible.mimeType,
    };
  } catch (e) {
    const message = e?.message || String(e);
    lastError = `sendImage failed: ${message}`;
    lastMediaDelivery = { messageId: null, at: new Date().toISOString(), status: 0, error: message };
    return { ok: false, error: message };
  }
}

async function safeSendTemplate(remoteJid, template, media) {
  const mode = await getContactMode(remoteJid);
  if (mode === "blocked" || mode === "unavailable") {
    return { ok: false, error: mode === "blocked" ? "CONTACT_BLOCKED" : "CONTACT_CONTROLS_UNAVAILABLE" };
  }
  if (!IS_META_CLOUD) return { ok: false, error: "META_PROVIDER_NOT_ENABLED" };
  if (!ready || !metaCloud.configured) return { ok: false, error: "META_CLOUD_NOT_READY" };
  const phone = cloudPhoneForJid(remoteJid);
  if (!phone) return { ok: false, error: "META_INVALID_DESTINATION" };
  try {
    getContact(remoteJid).lastBotSendAt = Date.now();
    const sent = await metaCloud.sendTemplate(phone, template, media);
    return {
      ...rememberSuccessfulCloudSend(remoteJid, `[Modelo ${sent.templateName || template?.name || "WhatsApp"}]`, sent),
      templateName: sent.templateName,
      category: sent.category,
      mediaSent: Boolean(media),
    };
  } catch (error) {
    const message = error?.message || String(error);
    lastError = `sendTemplate failed: ${message}`;
    lastReplyError = message;
    return { ok: false, error: message };
  }
}

async function safeSendPixQr(remoteJid, media) {
  const pixPayload = String(media?.pixPayload || "").trim();
  let candidate = media;
  if (!/^data:image\/(?:jpeg|png|webp);base64,/i.test(String(candidate?.dataUrl || ""))) {
    if (!pixPayload) return { ok: false, error: "PIX_PAYLOAD_UNAVAILABLE" };
    candidate = {
      ...media,
      dataUrl: await qrcode.toDataURL(pixPayload, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 640,
        type: "image/png",
      }),
      filename: "pix-vagafogo.png",
    };
  }

  let sent = await safeSendImage(remoteJid, candidate, "");
  if (sent.ok || !pixPayload || !candidate?.dataUrl || sent.error === "CONTACT_BLOCKED") return sent;

  // Se a imagem devolvida pelo provedor vier em um formato rejeitado, o QR e
  // reconstruido localmente a partir do mesmo copia e cola e enviado uma vez.
  try {
    const generated = {
      ...media,
      dataUrl: await qrcode.toDataURL(pixPayload, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 640,
        type: "image/png",
      }),
      filename: "pix-vagafogo.png",
    };
    if (generated.dataUrl === candidate.dataUrl) return sent;
    sent = await safeSendImage(remoteJid, generated, "");
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
  return sent;
}

// Status real de entrega (ticks do WhatsApp), so para mensagens QUE NOS enviamos.
// sendMessage() resolve quando o SERVIDOR aceita (1 tick); isso aqui mostra se
// a mensagem realmente chegou ao aparelho do destinatario (2 ticks) ou nao.
const WA_STATUS_LABEL = { 0: "ERROR", 1: "PENDING", 2: "SERVER_ACK (1 tick)", 3: "DELIVERY_ACK (2 ticks)", 4: "READ", 5: "PLAYED" };
function handleMessageStatusUpdate(updates) {
  for (const u of updates || []) {
    const id = u?.key?.id;
    if (!id || u.update?.status === undefined) continue;
    rememberMessageStatus(id, u.update.status);
    if (lastMediaDelivery?.messageId === id) {
      lastMediaDelivery = {
        ...lastMediaDelivery,
        status: Number(u.update.status),
        serverAcknowledged: Number(u.update.status) >= 2,
        deliveredToDevice: Number(u.update.status) >= 3,
        error: Number(u.update.status) === 0 ? "IMAGE_REJECTED_BY_WHATSAPP" : null,
      };
    }
    if (!botSentIds.has(id)) continue;
    if (LOG_LIFECYCLE) {
      console.log("[WA] Status da mensagem:", {
        to: u.key.remoteJid,
        id,
        status: WA_STATUS_LABEL[u.update.status] || u.update.status,
      });
    }
    void notifyMainBackend("/internal/agente/eventos/ack", { messageId: id, ack: Number(u.update.status) });
  }
}

function metaInboundAsGatewayMessage(item) {
  const remoteJid = `${item.phone}@s.whatsapp.net`;
  let message;
  if (item.text) {
    message = { conversation: item.text };
  } else if (item.type === "audio" || item.type === "voice") {
    message = { audioMessage: { ptt: true, mimetype: "audio/ogg" } };
  } else if (item.type === "image") {
    message = { imageMessage: { ...(item.marker ? { caption: item.marker } : {}) } };
  } else if (item.type === "video") {
    message = { videoMessage: { ...(item.marker ? { caption: item.marker } : {}) } };
  } else if (item.type === "document") {
    message = { documentMessage: { ...(item.marker ? { caption: item.marker } : {}) } };
  } else if (item.type === "sticker") {
    message = { stickerMessage: {} };
  } else {
    message = { conversation: item.marker || `[Mensagem ${item.type || "recebida"}]` };
  }
  return {
    key: { remoteJid, fromMe: false, id: item.id },
    pushName: item.name || undefined,
    messageTimestamp: Math.floor(Number(item.timestamp || Date.now()) / 1000),
    message,
  };
}

async function handleMetaWebhookPayload(payload) {
  const parsed = metaCloud.parseWebhook(payload);
  lastWebhookAt = new Date().toISOString();
  lastWebhookStatus = { inbound: parsed.inbound.length, statuses: parsed.statuses.length };

  for (const status of parsed.statuses) {
    if (!status.id) continue;
    rememberMessageStatus(status.id, status.ack);
    if (lastMediaDelivery?.messageId === status.id) {
      lastMediaDelivery = {
        ...lastMediaDelivery,
        status: status.ack,
        serverAcknowledged: status.ack >= 2,
        deliveredToDevice: status.ack >= 3,
        error: status.ack === 0 ? status.errors?.[0]?.message || "META_MESSAGE_FAILED" : null,
      };
    }
    if (LOG_LIFECYCLE) {
      console.log("[META] Status da mensagem:", {
        to: status.recipientId,
        id: status.id,
        status: status.status,
        billable: status.billable,
        category: status.category,
      });
    }
    void notifyMainBackend("/internal/agente/eventos/ack", {
      messageId: status.id,
      ack: status.ack,
      status: status.status,
      telefone: status.recipientId,
      timestamp: status.timestamp,
      billable: status.billable,
      category: status.category,
      pricingModel: status.pricingModel,
      conversationId: status.conversationId,
      errors: status.errors,
      provider: "meta_cloud",
    });
  }

  for (const item of parsed.inbound) {
    const gatewayMessage = metaInboundAsGatewayMessage(item);
    rememberIdentity([gatewayMessage.key.remoteJid], item.phone, item.name);
    await handleIncomingMessage(gatewayMessage);
  }
  return parsed;
}

// Registra na inbox quando um cliente tenta LIGAR (o bot nao atende chamadas).
async function handleCall(calls) {
  try {
    for (const call of calls || []) {
      const jid = call?.from || call?.chatId || call?.peerJid || null;
      // So registra o inicio da chamada (offer), uma vez por id.
      if (!jid) continue;
      if (call.status && call.status !== "offer") continue;
      if (seenCallId(call.id)) continue;
      const label = call.isVideo ? "📞 Chamada de vídeo recebida" : "📞 Ligação recebida";
      if (LOG_LIFECYCLE) console.log("[CALL]", { from: jid, video: !!call.isVideo, id: call.id });
      await conv.addMessage(jid, { from: "client", text: label, incUnread: true });
    }
  } catch (e) {
    console.error("[CALL] erro:", e?.message || e);
  }
}

function normalizeConnectedNumber(wid) {
  // wid usually looks like: "5562xxxxxxxx:device@s.whatsapp.net"
  if (!wid) return null;
  const base = wid.split("@")[0] || "";
  return base.split(":")[0] || null;
}

function unwrapMessageContent(message) {
  if (!message) return null;
  // Baileys can wrap messages in ephemeral/viewOnce containers.
  if (message.ephemeralMessage?.message) return unwrapMessageContent(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessageContent(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessageContent(message.viewOnceMessageV2.message);
  return message;
}

function getTextFromBaileysMessage(message) {
  const m = unwrapMessageContent(message);
  if (!m) return "";

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    m.templateButtonReplyMessage?.selectedId ||
    ""
  ).trim();
}

// Idade da mensagem em ms (usa messageTimestamp do Baileys, em segundos).
// Retorna 0 quando desconhecido (trata como recente, para nao ignorar algo ao vivo).
function msgAgeMs(msg) {
  const ts = msg && msg.messageTimestamp;
  let sec = 0;
  if (typeof ts === "number") sec = ts;
  else if (ts && typeof ts.toNumber === "function") sec = ts.toNumber();
  else if (ts) sec = Number(ts) || 0;
  if (!sec) return 0;
  return Date.now() - sec * 1000;
}

function messageTimestampMs(msg) {
  const ts = msg && msg.messageTimestamp;
  let sec = 0;
  if (typeof ts === "number") sec = ts;
  else if (ts && typeof ts.toNumber === "function") sec = ts.toNumber();
  else if (ts) sec = Number(ts) || 0;
  return sec > 0 ? Math.round(sec * 1000) : Date.now();
}

// Rotulo curto para mensagens sem texto (audio/imagem/etc.), para aparecerem na inbox.
function describeMedia(message) {
  const m = unwrapMessageContent(message);
  if (!m) return null;
  if (m.audioMessage) return m.audioMessage.ptt ? "🎤 Mensagem de voz" : "🎵 Áudio";
  if (m.imageMessage) return "🖼️ Imagem";
  if (m.videoMessage) return "🎬 Vídeo";
  if (m.stickerMessage) return "🟡 Figurinha";
  if (m.documentMessage) {
    const fn = m.documentMessage.fileName ? `: ${m.documentMessage.fileName}` : "";
    return `📎 Documento${fn}`;
  }
  if (m.locationMessage) return "📍 Localização";
  if (m.contactMessage || m.contactsArrayMessage) return "👤 Contato";
  return null;
}

// True quando a mensagem carrega conteudo real de usuario (texto/midia),
// ignorando recibos, reacoes e mensagens de protocolo.
function isRealUserMessage(message) {
  const m = unwrapMessageContent(message);
  if (!m) return false;
  if (m.protocolMessage || m.senderKeyDistributionMessage || m.reactionMessage) return false;
  return !!(
    m.conversation ||
    m.extendedTextMessage ||
    m.imageMessage ||
    m.videoMessage ||
    m.audioMessage ||
    m.documentMessage ||
    m.stickerMessage ||
    m.contactMessage ||
    m.locationMessage ||
    m.buttonsResponseMessage ||
    m.listResponseMessage ||
    m.templateButtonReplyMessage
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let lastBackendSuccessAt = 0;
let backendWakePromise = null;

async function ensureBackendAwake() {
  if (!BACKEND_URL) throw new Error("BACKEND_URL nao configurado");
  if (Date.now() - lastBackendSuccessAt < BACKEND_WAKE_AFTER_MS) return;
  if (backendWakePromise) return backendWakePromise;

  backendWakePromise = (async () => {
    let lastWakeError = null;
    for (let attempt = 1; attempt <= BACKEND_WAKE_ATTEMPTS; attempt += 1) {
      try {
        await axios.get(`${BACKEND_URL}/`, {
          timeout: BACKEND_WAKE_TIMEOUT_MS,
          headers: { Accept: "application/json" },
        });
        lastBackendSuccessAt = Date.now();
        if (attempt > 1) console.log(`[AI] Backend acordou na tentativa ${attempt}.`);
        return;
      } catch (error) {
        lastWakeError = error;
        if (attempt < BACKEND_WAKE_ATTEMPTS) await sleep(attempt * 1_500);
      }
    }
    throw lastWakeError || new Error("Falha ao acordar backend da IA");
  })();

  try {
    await backendWakePromise;
  } finally {
    backendWakePromise = null;
  }
}

// Config do bot (tempo de resposta / digitacao), lida do Firestore com cache de 60s.
const CONFIG_DEFAULTS = {
  typingEnabled: true,
  // Janela de silencio depois da ULTIMA mensagem recebida. Cada nova mensagem
  // reinicia a contagem para que o cliente possa concluir o raciocinio.
  replyDelayMs: 12000,
  typingMsPerChar: 45,   // velocidade da "digitacao"
  typingMinMs: 1500,
  typingMaxMs: 9000,
  followupStartTime: "07:45",
  followupEndTime: "18:00",
  followupTimezone: "America/Sao_Paulo",
  humanHandoffAutoReturnMinutes: 20,
  inactivityEnabled: INACTIVITY_ENABLED,
  inactivityFirstMinutes: Math.round(INACTIVITY_FIRST_MS / 60000),
  inactivitySecondMinutes: Math.round(INACTIVITY_SECOND_MS / 60000),
  inactivitySuspendMinutes: Math.round(INACTIVITY_SUSPEND_MS / 60000),
  inactivityFirstMessage: INACTIVITY_MESSAGES[1],
  inactivitySecondMessage: INACTIVITY_MESSAGES[2],
  inactivitySuspendMessage: INACTIVITY_MESSAGES[3],
  audioNoticeEnabled: true,
  audioNoticeCooldownMinutes: Math.max(1, Math.round(AUDIO_NOTICE_COOLDOWN_MS / 60000)),
  audioNoticeText: AUDIO_NOTICE_TEXT,
};
let _cfg = null;
let _cfgAt = 0;
async function getBotConfig() {
  const now = Date.now();
  if (_cfg && now - _cfgAt < 60000) return _cfg;
  _cfgAt = now;
  try {
    const db = initFirebase();
    if (db) {
      const snap = await db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC).get();
      const d = (snap.exists && snap.data()) || {};
      const inactivityFirstMinutes = Math.max(5, Number.isFinite(d.inactivityFirstMinutes)
        ? d.inactivityFirstMinutes
        : CONFIG_DEFAULTS.inactivityFirstMinutes);
      const inactivitySecondMinutes = Math.max(inactivityFirstMinutes + 5, Number.isFinite(d.inactivitySecondMinutes)
        ? d.inactivitySecondMinutes
        : CONFIG_DEFAULTS.inactivitySecondMinutes);
      const inactivitySuspendMinutes = Math.max(inactivitySecondMinutes + 5, Number.isFinite(d.inactivitySuspendMinutes)
        ? d.inactivitySuspendMinutes
        : CONFIG_DEFAULTS.inactivitySuspendMinutes);
      _cfg = {
        typingEnabled: d.typingEnabled !== undefined ? !!d.typingEnabled : CONFIG_DEFAULTS.typingEnabled,
        replyDelayMs: Number.isFinite(d.replyDelayMs) && d.replyDelayMs > 0 ? d.replyDelayMs : CONFIG_DEFAULTS.replyDelayMs,
        typingMsPerChar: Number.isFinite(d.typingMsPerChar) ? d.typingMsPerChar : CONFIG_DEFAULTS.typingMsPerChar,
        typingMinMs: Number.isFinite(d.typingMinMs) ? d.typingMinMs : CONFIG_DEFAULTS.typingMinMs,
        typingMaxMs: Number.isFinite(d.typingMaxMs) ? d.typingMaxMs : CONFIG_DEFAULTS.typingMaxMs,
        followupStartTime: /^\d{2}:\d{2}$/.test(String(d.followupStartTime || "")) ? String(d.followupStartTime) : CONFIG_DEFAULTS.followupStartTime,
        followupEndTime: /^\d{2}:\d{2}$/.test(String(d.followupEndTime || "")) ? String(d.followupEndTime) : CONFIG_DEFAULTS.followupEndTime,
        followupTimezone: String(d.followupTimezone || CONFIG_DEFAULTS.followupTimezone).slice(0, 80),
        humanHandoffAutoReturnMinutes: Math.max(1, Math.min(1440, Number.isFinite(d.humanHandoffAutoReturnMinutes)
          ? d.humanHandoffAutoReturnMinutes
          : CONFIG_DEFAULTS.humanHandoffAutoReturnMinutes)),
        inactivityEnabled: d.inactivityEnabled !== undefined ? !!d.inactivityEnabled : CONFIG_DEFAULTS.inactivityEnabled,
        inactivityFirstMinutes,
        inactivitySecondMinutes,
        inactivitySuspendMinutes,
        inactivityFirstMessage: String(d.inactivityFirstMessage || CONFIG_DEFAULTS.inactivityFirstMessage).slice(0, 1000),
        inactivitySecondMessage: String(d.inactivitySecondMessage || CONFIG_DEFAULTS.inactivitySecondMessage).slice(0, 1000),
        inactivitySuspendMessage: String(d.inactivitySuspendMessage || CONFIG_DEFAULTS.inactivitySuspendMessage).slice(0, 1200),
        audioNoticeEnabled: d.audioNoticeEnabled !== undefined ? !!d.audioNoticeEnabled : CONFIG_DEFAULTS.audioNoticeEnabled,
        audioNoticeCooldownMinutes: Math.max(1, Math.min(1440, Number.isFinite(d.audioNoticeCooldownMinutes)
          ? d.audioNoticeCooldownMinutes
          : CONFIG_DEFAULTS.audioNoticeCooldownMinutes)),
        audioNoticeText: resolvedAudioNoticeText(d.audioNoticeText).slice(0, 2000),
      };
    }
  } catch {
    /* usa cache/defaults */
  }
  if (!_cfg) _cfg = { ...CONFIG_DEFAULTS };
  return _cfg;
}

function clockMinutes(value, fallback) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ""));
  if (!match) return fallback;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59 ? hours * 60 + minutes : fallback;
}

function withinFollowupWindow(config, timestamp = Date.now()) {
  const timeZone = String(config.followupTimezone || CONFIG_DEFAULTS.followupTimezone);
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(timestamp));
  } catch {
    return false;
  }
  const hours = Number(parts.find((part) => part.type === "hour")?.value);
  const minutes = Number(parts.find((part) => part.type === "minute")?.value);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return false;
  const current = hours * 60 + minutes;
  const start = clockMinutes(config.followupStartTime, 7 * 60 + 45);
  const end = clockMinutes(config.followupEndTime, 18 * 60);
  if (start === end) return false;
  return start < end ? current >= start && current < end : current >= start || current < end;
}

function queuedClientMessages(remoteJid) {
  return Boolean(pendingReplies.get(remoteJid)?.texts?.length);
}

// Envia a resposta do bot simulando "digitando...". A janela configurada para
// agrupar mensagens e aplicada ANTES da consulta a IA, em scheduleFlush.
// Retorna { ok, error } -- NUNCA assuma que foi entregue so por nao ter lancado excecao.
async function humanizedSend(remoteJid, text, options = {}) {
  const cfg = await getBotConfig();
  if (options.botOnly === true && await getContactMode(remoteJid) !== "bot") {
    return { ok: false, error: "BOT_MODE_CHANGED", cancelled: true };
  }
  if (options.cancelIfPending === true && queuedClientMessages(remoteJid)) {
    return { ok: false, error: "NEW_CLIENT_MESSAGES_PENDING", cancelled: true, stale: true };
  }
  if (cfg.typingEnabled) {
    if (sock) {
      try {
        await sock.sendPresenceUpdate("composing", remoteJid);
      } catch {}
    }
    const dur = Math.min(
      cfg.typingMaxMs,
      Math.max(cfg.typingMinMs, Math.round(String(text).length * cfg.typingMsPerChar))
    );
    await sleep(dur);
    if (sock) {
      try {
        await sock.sendPresenceUpdate("paused", remoteJid);
      } catch {}
    }
  }
  // O cliente pode ter complementado a pergunta enquanto o bot simulava a
  // digitacao. Nesse caso a resposta pronta ja esta desatualizada e o novo lote
  // deve ser interpretado junto, sem o bot falar por cima do cliente.
  if (options.cancelIfPending === true && queuedClientMessages(remoteJid)) {
    return { ok: false, error: "NEW_CLIENT_MESSAGES_PENDING", cancelled: true, stale: true };
  }
  if (options.botOnly === true && await getContactMode(remoteJid) !== "bot") {
    return { ok: false, error: "BOT_MODE_CHANGED", cancelled: true };
  }
  return safeSendText(remoteJid, text);
}

function isExplicitHumanHandoffRequest(value) {
  const normalized = normalizeReplyFingerprint(value);
  if (!normalized) return false;
  if (/\b(nao|nem)\s+(quero|preciso|gostaria)\b.{0,25}\b(atendente|humano|pessoa da equipe)\b/.test(normalized)) {
    return false;
  }
  return /\b(falar|conversar)\s+(com\s+)?(um|uma)?\s*(atendente|humano|pessoa da equipe)\b/.test(normalized)
    || /\b(quero|gostaria|preciso|prefiro|pode|podem|consigo|tem como)\b.{0,45}\b(atendente|atendimento humano|pessoa da equipe)\b/.test(normalized)
    || /\b(me\s+)?(transfere|encaminha|passa)\b.{0,35}\b(atendente|equipe|humano)\b/.test(normalized)
    || /^(atendente|atendimento humano|falar com atendente)$/i.test(normalized);
}

function normalizeHumanHandoff(value = {}) {
  const allowedReasons = new Set([
    "alteracao_reserva",
    "cancelamento_reserva",
    "problema_pagamento",
    "solicitacao_cliente",
    "excecao_operacional",
  ]);
  const reason = String(value?.motivo || "excecao_operacional").trim().toLowerCase();
  return {
    motivo: allowedReasons.has(reason) ? reason : "excecao_operacional",
    resumo: String(value?.resumo || "Atendimento depende da equipe.").trim().slice(0, 600),
  };
}

async function notifyHumanHandoffWithRetry(payload, attempt = 0) {
  const delivered = await notifyMainBackend("/internal/agente/eventos/atendimento-humano", payload);
  if (delivered || attempt >= 2) return delivered;
  const timer = setTimeout(
    () => void notifyHumanHandoffWithRetry(payload, attempt + 1),
    attempt === 0 ? 15_000 : 60_000,
  );
  timer.unref?.();
  return false;
}

async function activateHumanHandoff(remoteJid, phone, contactName, handoffValue, sourceMessageId, lastMessage) {
  const handoff = normalizeHumanHandoff(handoffValue);
  const sourceId = String(sourceMessageId || `handoff-${phone || remoteJid}-${Date.now()}`).slice(0, 180);
  await setContactMode(remoteJid, "human", {
    phone,
    name: contactName,
    reason: handoff.motivo,
    updatedBy: "bot_handoff",
  });
  await conv.setStatus(remoteJid, "human", {
    lastActivityAt: Date.now(),
    unread: 1,
    awaitingClientSince: null,
    inactivityStage: 0,
    inactivityLastSentAt: null,
    suspendedAt: null,
  });
  if (!phone) return;
  await notifyMainBackend("/internal/agente/ferramentas/lead", {
    sessionId: `whatsapp_${phone}`,
    telefone: phone,
    nome: contactName || undefined,
    etapa: "atendimento_humano",
    resultado: "atendimento_humano",
    motivo: handoff.motivo,
    proximaAcao: "Equipe deve assumir e continuar o atendimento pelo WhatsApp",
    resumo: handoff.resumo,
  });
  await notifyHumanHandoffWithRetry({
    telefone: phone,
    nome: contactName || undefined,
    motivo: handoff.motivo,
    resumo: handoff.resumo,
    ultimaMensagem: String(lastMessage || "").trim().slice(0, 500),
    sourceMessageId: sourceId,
  });
}

async function handoffRequestedByCustomer(remoteJid, phone, contactName, sourceMessageId, lastMessage) {
  const confirmation = "Claro! Encaminhei seu atendimento para nossa equipe. Assim que alguém estiver disponível, continuará por aqui com as informações que você já enviou.";
  await activateHumanHandoff(
    remoteJid,
    phone,
    contactName,
    { motivo: "solicitacao_cliente", resumo: "Cliente solicitou atendimento de uma pessoa da equipe." },
    sourceMessageId,
    lastMessage,
  );
  const sent = await humanizedSend(remoteJid, confirmation);
  if (sent.ok) {
    await conv.addMessage(remoteJid, { from: "bot", text: confirmation });
  } else {
    await conv.addMessage(remoteJid, {
      from: "bot",
      text: `⚠️ Atendimento humano solicitado, mas a confirmação não foi entregue (${sent.error}).`,
    });
  }
}

// Retorna { ok, error, messageId }. Erros (timeout, sessao invalida, desconexao) NAO sao
// lancados: quem chama decide o que fazer (ex.: nao gravar como enviado no painel).
function metaQuickRepliesFor(text) {
  if (!IS_META_CLOUD || String(text || "").length > 1024) return [];
  const normalized = String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (/prefere pagar por pix ou cartao|pix ou cartao de credito/.test(normalized)) {
    return [{ id: "payment_pix", title: "PIX" }, { id: "payment_card", title: "Cartão" }];
  }
  if (/prefere concluir.+whatsapp.+site|whatsapp ou pelo site oficial/.test(normalized)) {
    return [{ id: "channel_whatsapp", title: "Pelo WhatsApp" }, { id: "channel_site", title: "Site oficial" }];
  }
  if (/aceita receber campanhas|receber campanhas e novidades/.test(normalized)) {
    return [{ id: "marketing_yes", title: "Sim, aceito" }, { id: "marketing_no", title: "Não, obrigado" }];
  }
  if (/esta tudo correto.+pagamento|tudo correto para seguirmos/.test(normalized)) {
    return [{ id: "summary_confirm", title: "Confirmar" }, { id: "summary_fix", title: "Corrigir" }];
  }
  return [];
}

async function safeSendText(remoteJid, text) {
  if (!text) return { ok: false, error: "texto vazio" };
  const mode = await getContactMode(remoteJid);
  if (mode === "blocked" || mode === "unavailable") {
    return { ok: false, error: mode === "blocked" ? "CONTACT_BLOCKED" : "CONTACT_CONTROLS_UNAVAILABLE" };
  }
  if (IS_META_CLOUD) {
    if (!ready || !metaCloud.configured) {
      const error = "META_CLOUD_NOT_READY";
      lastError = `sendMessage failed: ${error}`;
      lastReplyError = error;
      return { ok: false, error };
    }
    const phone = cloudPhoneForJid(remoteJid);
    if (!phone) return { ok: false, error: "META_INVALID_DESTINATION" };
    try {
      getContact(remoteJid).lastBotSendAt = Date.now();
      const quickReplies = metaQuickRepliesFor(text);
      const sent = quickReplies.length
        ? await metaCloud.sendButtons(phone, text, quickReplies)
        : await metaCloud.sendText(phone, text);
      const result = rememberSuccessfulCloudSend(remoteJid, text, sent);
      if (LOG_LIFECYCLE) {
        console.log("[META] Mensagem enviada:", { to: phone, id: result.messageId, preview: lastReplyPreview });
      }
      return result;
    } catch (error) {
      const message = error?.message || String(error);
      lastError = `sendMessage failed: ${message}`;
      lastReplyError = message;
      console.error("[META] sendMessage failed:", message);
      return { ok: false, error: message };
    }
  }
  if (!sock) {
    const error = "WhatsApp socket not initialized";
    lastError = `sendMessage failed: ${error}`;
    lastReplyError = error;
    return { ok: false, error };
  }
  try {
    // Marca ANTES de enviar: fecha a corrida entre o eco do Baileys e o registro do id.
    getContact(remoteJid).lastBotSendAt = Date.now();
    const sent = await sock.sendMessage(remoteJid, { text }, { timeoutMs: 20_000 });
    rememberBotSentId(sent?.key?.id);
    markActivity(remoteJid);
    lastReplyAt = new Date().toISOString();
    lastReplyTo = remoteJid;
    lastReplyPreview = String(text).replace(/\s+/g, " ").slice(0, 160);
    lastReplyError = null;
    if (LOG_LIFECYCLE) {
      console.log("[WA] Mensagem enviada:", { to: remoteJid, id: sent?.key?.id, preview: lastReplyPreview });
    }
    return { ok: true, error: null, messageId: sent?.key?.id || null };
  } catch (e) {
    const msg = e?.message || String(e);
    lastError = `sendMessage failed: ${msg}`;
    lastReplyError = msg;
    console.error("[WA] sendMessage failed:", msg);
    return { ok: false, error: msg };
  }
}

// Serializa e torna idempotentes os envios iniciados pelo painel ou pelo
// backend principal. O requestId tambem fica no historico temporario; assim um
// retry apos timeout/redeploy nao dispara a mesma mensagem novamente.
const outboundSendLocks = new Map();
async function hasRecentExactOutbound(jids, text) {
  const expected = String(text || "").trim();
  if (!expected) return false;
  const cutoff = Date.now() - outboundIdempotency.SEMANTIC_WINDOW_MS;
  for (const jid of [...new Set((jids || []).filter(Boolean))]) {
    const messages = await conv.getMessages(jid);
    if (messages.some((message) =>
      ["agent", "bot"].includes(message.from)
      && Number(message.ts || 0) >= cutoff
      && String(message.text || "").trim() === expected
    )) return true;
  }
  return false;
}

async function sendRecordedText(remoteJid, text, from, requestId, aliasJids = [], dedupeIdentity = "", sendOptions = {}) {
  const normalizedRequestId = String(requestId || "").trim().slice(0, 160);
  const idempotencyJids = [...new Set([remoteJid, ...aliasJids].filter(Boolean))];
  if (normalizedRequestId && (await Promise.all(
    idempotencyJids.map((jid) => conv.hasMessageSource(jid, normalizedRequestId))
  )).some(Boolean)) {
    return { ok: true, error: null, messageId: null, duplicate: true };
  }
  // Compatibilidade com integracoes antigas que ainda nao enviam requestId.
  // O historico persistido bloqueia imediatamente textos identicos recentes.
  if (!normalizedRequestId && await hasRecentExactOutbound(idempotencyJids, text)) {
    return { ok: true, error: null, messageId: null, duplicate: true };
  }
  const lockKey = normalizedRequestId ? `${remoteJid}\0${normalizedRequestId}` : null;
  if (lockKey && outboundSendLocks.has(lockKey)) return outboundSendLocks.get(lockKey);
  const operation = (async () => {
    if (normalizedRequestId && (await Promise.all(
      idempotencyJids.map((jid) => conv.hasMessageSource(jid, normalizedRequestId))
    )).some(Boolean)) {
      return { ok: true, error: null, messageId: null, duplicate: true };
    }
    const persistentClaim = await outboundIdempotency.claimOutbound({
      requestId: normalizedRequestId,
      identity: normalizeRealPhone(dedupeIdentity) || realPhone(remoteJid) || remoteJid,
      text,
    });
    if (!persistentClaim.claimed) {
      if (persistentClaim.duplicate) return { ok: true, error: null, messageId: null, duplicate: true };
      return { ok: false, error: "IDEMPOTENT_SEND_IN_PROGRESS", retryable: true };
    }
    const sent = IS_META_CLOUD && sendOptions?.template
      ? await safeSendTemplate(remoteJid, sendOptions.template, sendOptions.media)
      : await safeSendText(remoteJid, text);
    await outboundIdempotency.finishOutbound(persistentClaim, sent).catch((error) => {
      console.error("[IDEMPOTENCY] Falha ao concluir envio:", error?.message || error);
    });
    if (!sent.ok) return sent;
    await conv.addMessage(remoteJid, {
      from,
      text,
      ...(normalizedRequestId ? { sourceId: normalizedRequestId } : {}),
    });
    return { ...sent, duplicate: false };
  })();
  if (lockKey) outboundSendLocks.set(lockKey, operation);
  try {
    return await operation;
  } finally {
    if (lockKey && outboundSendLocks.get(lockKey) === operation) outboundSendLocks.delete(lockKey);
  }
}

function normalizeReplyFingerprint(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " <link> ")
    .replace(/[^a-z0-9<>]+/g, " ")
    .trim();
}

const REPLY_OVERLAP_STOP_WORDS = new Set([
  "a", "as", "ao", "aos", "com", "da", "das", "de", "do", "dos", "e", "em", "essa", "esse",
  "esta", "este", "eu", "foi", "na", "nas", "no", "nos", "o", "os", "ou", "para", "por", "que",
  "se", "ser", "sua", "seu", "um", "uma", "voce", "voces",
]);

function meaningfulReplyWords(value) {
  return new Set(
    normalizeReplyFingerprint(value)
      .split(/\s+/)
      .filter((word) => word.length >= 3 && !REPLY_OVERLAP_STOP_WORDS.has(word))
  );
}

function replyParagraphsOverlap(left, right) {
  const leftNormalized = normalizeReplyFingerprint(left);
  const rightNormalized = normalizeReplyFingerprint(right);
  if (!leftNormalized || !rightNormalized) return false;
  if (leftNormalized === rightNormalized) return true;
  const leftWords = meaningfulReplyWords(left);
  const rightWords = meaningfulReplyWords(right);
  if (leftWords.size < 8 || rightWords.size < 8) return false;
  let intersection = 0;
  for (const word of leftWords) if (rightWords.has(word)) intersection += 1;
  const containment = intersection / Math.min(leftWords.size, rightWords.size);
  const jaccard = intersection / (leftWords.size + rightWords.size - intersection);
  return containment >= 0.82 && jaccard >= 0.6;
}

function compactReplyAgainstRecentBot(reply, history) {
  const previous = [...(Array.isArray(history) ? history : [])]
    .reverse()
    .find((item) => item?.from === "bot" && Date.now() - Number(item?.ts || 0) <= 3 * 60 * 1000);
  if (!previous?.text) return reply;
  const previousParagraphs = String(previous.text).split(/\n\s*\n+/).map((item) => item.trim()).filter(Boolean);
  const kept = [];
  for (const paragraph of String(reply).split(/\n\s*\n+/).map((item) => item.trim()).filter(Boolean)) {
    const duplicate = [...previousParagraphs, ...kept].some((reference) => replyParagraphsOverlap(paragraph, reference));
    if (!duplicate) kept.push(paragraph);
  }
  return kept.join("\n\n").trim();
}

function isTerminalCustomerAcknowledgement(value) {
  const normalized = normalizeReplyFingerprint(value);
  if (!normalized || String(value || "").includes("?")) return false;
  const words = normalized.split(/\s+/).filter(Boolean);
  if (words.length > 9) return false;
  const continuation = new Set([
    "mas", "porem", "ainda", "tambem", "quero", "gostaria", "preciso",
    "pode", "podem", "como", "quando", "onde", "qual", "quanto",
    "reserva", "reservar", "pagamento", "pix", "cartao", "site",
    "horario", "data", "valor", "vaga", "disponibilidade",
  ]);
  if (words.some((word) => continuation.has(word))) return false;
  const acknowledgements = new Set([
    "obrigado", "obrigada", "obg", "agradeco", "valeu", "vlw", "otimo",
    "otima", "perfeito", "perfeita", "entendi", "certo", "beleza", "show",
  ]);
  return words.some((word) => acknowledgements.has(word)) || words.includes("tchau") || words.includes("ate");
}

function hasCommercialConversationContext(messages) {
  const text = normalizeReplyFingerprint(
    (Array.isArray(messages) ? messages : [])
      .map((item) => String(item?.text || ""))
      .join(" ")
  );
  return /\b(reserva|reservar|disponibilidade|vaga|preco|valor|brunch|trilha|combo|visita|educacao ambiental)\b/.test(text);
}

async function reportResolvedConversation(remoteJid, customerText, botReply, history = [], phoneOverride = "") {
  const deferred = isCustomerDeferringDecision(customerText);
  const completedVisit = isCustomerReferringToCompletedVisit(customerText);
  if (!isTerminalCustomerAcknowledgement(customerText) && !deferred && !completedVisit) return false;
  if (!deferred && !completedVisit && shouldAwaitClient(botReply)) return false;
  if (!hasCommercialConversationContext(history)) return false;
  const phone = String(phoneOverride || realPhone(remoteJid) || "").replace(/\D/g, "");
  if (!phone) return false;
  return notifyMainBackend("/internal/agente/eventos/atendimento-resolvido", {
    telefone: phone,
    motivo: deferred ? "cliente_adiou_decisao" : completedVisit ? "visita_ja_realizada" : "duvida_resolvida",
  });
}

async function reportInactivityStage(remoteJid, phoneOverride, stage) {
  const phone = String(phoneOverride || realPhone(remoteJid) || "").replace(/\D/g, "");
  if (!phone) return false;
  return notifyMainBackend("/internal/agente/eventos/inatividade", {
    telefone: phone,
    tentativa: stage,
  });
}

let resolvedHistoryReconciled = false;
async function reconcileResolvedConversationsFromHistory() {
  if (resolvedHistoryReconciled) return;
  resolvedHistoryReconciled = true;
  let deliveryFailed = false;
  try {
    const conversations = await conv.listConversations();
    for (const item of conversations) {
      if (!item?.jid || item.lastFrom !== "bot") continue;
      if (await getContactMode(item.jid) !== "bot") continue;
      const messages = await conv.getMessages(item.jid);
      if (messages.length < 3) {
        const lastSummary = String(item.lastMessage || "").trim();
        const safeSummary = lastSummary
          && !item.awaitingClientSince
          && !/\b(desculpe|erro|falha|nao consegui|indisponivel)\b/.test(normalizeReplyFingerprint(lastSummary));
        const phone = String(item.phone || realPhone(item.jid) || "").replace(/\D/g, "");
        if (safeSummary && phone) {
          const reported = await notifyMainBackend(
            "/internal/agente/eventos/atendimento-resolvido",
            { telefone: phone },
          );
          if (!reported) deliveryFailed = true;
        }
        continue;
      }
      const last = messages[messages.length - 1];
      if (item.awaitingClientSince && !shouldAwaitClient(last.text)) {
        // Corrige sessoes antigas armadas apenas porque a URL do checkout
        // continha um "?". Nenhuma mensagem e enviada nesta reconciliacao.
        await conv.setStatus(item.jid, "bot", {
          awaitingClientSince: null,
          inactivityStage: 0,
          inactivityLastSentAt: null,
          suspendedAt: null,
        });
      }
      let clientIndex = messages.length - 2;
      while (clientIndex >= 0 && messages[clientIndex]?.from !== "client") clientIndex -= 1;
      if (clientIndex < 0) continue;
      const clientMessage = messages[clientIndex];
      const customerText = clientMessage.text;
      const history = messages.slice(0, clientIndex + 1);
      const deferred = isCustomerDeferringDecision(customerText);
      const completedVisit = isCustomerReferringToCompletedVisit(customerText);
      const eligible = (isTerminalCustomerAcknowledgement(customerText) || deferred || completedVisit)
        && (deferred || completedVisit || !shouldAwaitClient(last.text))
        && hasCommercialConversationContext(history);
      const reported = await reportResolvedConversation(
        item.jid,
        customerText,
        last.text,
        history,
        item.phone,
      );
      if (deferred || completedVisit) {
        // Tambem corrige sessoes criadas antes desta regra: um redeploy nao
        // pode manter uma retomada antiga armada para quem decidiu voltar depois.
        await conv.setStatus(item.jid, "bot", {
          awaitingClientSince: null,
          inactivityStage: 0,
          inactivityLastSentAt: null,
          suspendedAt: null,
          ...(reported ? { leadClosureReportedAt: Date.now() } : {}),
        });
      }
      if (eligible && !reported) deliveryFailed = true;
    }
  } catch (error) {
    deliveryFailed = true;
    console.error("[LEADS] Falha ao reconciliar atendimentos resolvidos:", error?.message || error);
  } finally {
    if (deliveryFailed) {
      resolvedHistoryReconciled = false;
      const retryTimer = setTimeout(() => void reconcileResolvedConversationsFromHistory(), 10000);
      retryTimer.unref?.();
    }
  }
}

async function isRecentExactBotReply(remoteJid, reply) {
  const expected = normalizeReplyFingerprint(reply);
  if (!expected) return false;
  const messages = await conv.getMessages(remoteJid);
  const previous = [...messages].reverse().find((item) => item.from === "bot");
  return Boolean(
    previous
    && Date.now() - Number(previous.ts || 0) <= 2 * 60 * 1000
    && normalizeReplyFingerprint(previous.text) === expected
  );
}

// Qualquer falha em responder (backend fora, DeepSeek fora, resposta vazia,
// envio no WhatsApp falhou) passa por aqui: tenta avisar o cliente com um
// texto generico E SEMPRE grava no painel com a bolinha, para um humano ver.
// Sem isso, falhas antes do envio (ex.: erro no DeepSeek) ficavam invisiveis
// no painel -- o cliente recebia o aviso generico, mas ninguem na equipe sabia.
async function notifyReplyFailure(remoteJid, reason, fallbackText) {
  console.error("[BOT] Falha ao responder:", reason);
  // Usa humanizedSend (nao safeSendText direto): respeita a simulacao de
  // digitacao e nao envia um aviso obsoleto se o cliente complementou a fala.
  const sent = await humanizedSend(remoteJid, fallbackText, { botOnly: true, cancelIfPending: true });
  if (sent.cancelled === true) {
    if (LOG_LIFECYCLE) console.log("[STALE] Aviso de falha suprimido; conversa mudou:", { jid: remoteJid, reason: sent.error });
    return;
  }
  const sendNote = sent.ok ? "" : ` | aviso tambem falhou ao enviar: ${sent.error}`;
  await conv.addMessage(remoteJid, {
    from: "bot",
    text: `⚠️ O bot não conseguiu responder normalmente (${reason})${sendNote}. Pode precisar de atendimento manual.`,
    incUnread: true,
  });
}

// Chama o backend (IA) com a(s) pergunta(s) e envia UMA resposta ao contato.
async function answerWithBackend(remoteJid, currentMessages) {
  if (await getContactMode(remoteJid) !== "bot") return;
  if (!BACKEND_URL) {
    lastError = "BACKEND_URL is not configured";
    await notifyReplyFailure(remoteJid, "BACKEND_URL nao configurado", "Desculpe, o servidor está sem configuração no momento.");
    return;
  }

  try {
    const entries = Array.isArray(currentMessages) ? currentMessages : [];
    const pergunta = entries.map((item) => String(item?.text || "").trim()).filter(Boolean).join("\n");
    if (!pergunta) return;
    const currentIds = new Set(entries.map((item) => String(item?.id || "")).filter(Boolean));
    const currentStartedAt = Math.min(...entries.map((item) => Number(item?.ts || 0)).filter((value) => value > 0));
    const storedHistory = await conv.getMessages(remoteJid);
    const historico = storedHistory
      .filter((item) => !currentIds.has(String(item?.id || "")) && (!Number.isFinite(currentStartedAt) || Number(item?.ts || 0) < currentStartedAt))
      .slice(-BACKEND_HISTORY_MESSAGES)
      .map((item) => ({
        role: item.from === "client" ? "user" : "assistant",
        content: String(item.text || "").trim().slice(0, 4096),
      }))
      .filter((item) => item.content);
    const phone = realPhone(remoteJid);
    const contactName = knownNames.get(remoteJid) || null;
    const sessionIdentity = phone
      ? `whatsapp_${phone}`
      : `whatsapp_unresolved_${String(remoteJid).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80)}`;
    await ensureBackendAwake();
    const response = await axiosClient.post(
      `${BACKEND_URL}/ask`,
      {
        pergunta,
        session_id: sessionIdentity,
        mode: "whatsapp",
        telefone: phone,
        nome_contato: contactName,
        historico,
      },
      INTERNAL_API_TOKEN ? { headers: { "X-Internal-Token": INTERNAL_API_TOKEN } } : undefined
    );
    lastBackendSuccessAt = Date.now();

    let reply = String(response?.data?.resposta || "").trim();
    if (!reply) {
      await notifyReplyFailure(remoteJid, "resposta vazia do backend", "Desculpe, não consegui gerar uma resposta agora.");
      return;
    }

    if (await getContactMode(remoteJid) !== "bot") {
      if (LOG_LIFECYCLE) console.log("[PAUSED] Resposta da IA suprimida apos troca de modo:", { jid: remoteJid });
      return;
    }

    // Se o cliente enviou outra mensagem enquanto a IA elaborava esta resposta,
    // esta resposta ficou desatualizada. O proximo lote recebe o historico inteiro
    // e responde ao contexto consolidado, evitando duas respostas contraditorias.
    if (queuedClientMessages(remoteJid)) {
      if (LOG_LIFECYCLE) console.log("[STALE] Resposta suprimida; ha novas mensagens do cliente:", { jid: remoteJid });
      return;
    }

    const media = response?.data?.media;
    const additionalMessages = Array.isArray(response?.data?.mensagens_adicionais)
      ? response.data.mensagens_adicionais
        .map((item) => String(item || "").trim().slice(0, 4096))
        .filter(Boolean)
        .slice(0, 3)
      : [];
    const handoff = response?.data?.handoff && typeof response.data.handoff === "object"
      ? response.data.handoff
      : null;
    if (!media) {
      const compactedReply = compactReplyAgainstRecentBot(reply, storedHistory);
      if (!compactedReply) {
        if (LOG_LIFECYCLE) console.log("[DEDUP] Resposta recente semanticamente repetida suprimida:", { jid: remoteJid });
        return;
      }
      reply = compactedReply;
    }
    if (!media && await isRecentExactBotReply(remoteJid, reply)) {
      if (LOG_LIFECYCLE) console.log("[DEDUP] Resposta identica recente suprimida:", { jid: remoteJid });
      return;
    }

    lastError = null;
    let sent;
    const deliveredTexts = [];
    if (media?.type === "gallery" && Array.isArray(media?.items) && media.items.length) {
      sent = { ok: true, error: null };
      for (const item of media.items.slice(0, 3)) {
        if (queuedClientMessages(remoteJid)) {
          sent = { ok: false, error: "NEW_CLIENT_MESSAGES_PENDING", cancelled: true, stale: true };
          break;
        }
        const caption = String(item?.legenda || item?.titulo || "").trim().slice(0, 500);
        const imageSent = await safeSendImage(remoteJid, item, caption);
        if (!imageSent.ok) {
          sent = imageSent;
          break;
        }
      }
      if (sent.ok && reply) sent = await humanizedSend(remoteJid, reply, { botOnly: true, cancelIfPending: true });
    } else if (media?.type === "pix" && media?.pixPayload) {
      // PIX e uma entrega transacional: depois de iniciar, envia na ordem QR,
      // copia e cola e orientacao. Mensagens novas do cliente nao podem cortar
      // o fluxo no meio e deixa-lo apenas com uma das tres partes.
      const imageSent = queuedClientMessages(remoteJid)
        ? { ok: false, error: "NEW_CLIENT_MESSAGES_PENDING", cancelled: true, stale: true }
        : await safeSendPixQr(remoteJid, media);
      sent = imageSent;
      if (sent.ok) {
        for (const [index, text] of [reply, ...additionalMessages].entries()) {
          if (await getContactMode(remoteJid) !== "bot") {
            sent = { ok: false, error: "BOT_MODE_CHANGED", cancelled: true };
            break;
          }
          const textSent = index === 0
            ? await safeSendText(remoteJid, text)
            : await humanizedSend(remoteJid, text, { botOnly: true, cancelIfPending: false });
          sent = textSent;
          if (!textSent.ok) break;
          deliveredTexts.push(text);
        }
      }
    } else if (media?.type === "image" && media?.dataUrl) {
      const imageSent = queuedClientMessages(remoteJid)
        ? { ok: false, error: "NEW_CLIENT_MESSAGES_PENDING", cancelled: true, stale: true }
        : await safeSendImage(remoteJid, media, "");
      sent = imageSent.ok
        ? await humanizedSend(remoteJid, reply, { botOnly: true, cancelIfPending: true })
        : imageSent;
    } else {
      sent = await humanizedSend(remoteJid, reply, { botOnly: true, cancelIfPending: true });
    }
    if (sent.cancelled === true) {
      for (const text of deliveredTexts) {
        await conv.addMessage(remoteJid, { from: "bot", text });
      }
      const event = sent.stale ? "[STALE] Envio automatico cancelado; cliente complementou a mensagem:" : "[PAUSED] Envio automatico cancelado apos troca de modo:";
      if (LOG_LIFECYCLE) console.log(event, { jid: remoteJid, reason: sent.error });
      return;
    }
    if (sent.ok) {
      const textsToStore = deliveredTexts.length ? deliveredTexts : [reply];
      for (const text of textsToStore) {
        await conv.addMessage(remoteJid, { from: "bot", text });
      }
      if (handoff) {
        const sourceMessageId = [...entries].reverse().find((item) => item?.id)?.id;
        await activateHumanHandoff(
          remoteJid,
          phone,
          contactName,
          handoff,
          sourceMessageId,
          pergunta,
        );
        return;
      }
      const finalReply = textsToStore[textsToStore.length - 1] || reply;
      const customerDeferred = isCustomerDeferringDecision(pergunta);
      const customerCompletedVisit = isCustomerReferringToCompletedVisit(pergunta);
      // Bot respondeu -> sem bolinha de notificacao nesta conversa.
      await conv.setStatus(remoteJid, "bot", {
        lastActivityAt: Date.now(),
        unread: 0,
        inactivityStage: 0,
        // "Vou decidir/depois volto" encerra este ciclo por escolha do cliente.
        // Mesmo que a IA deixe um convite passivo, nao devemos insistir.
        awaitingClientSince: !customerDeferred && !customerCompletedVisit && shouldAwaitClient(finalReply) ? Date.now() : null,
        inactivityLastSentAt: null,
        suspendedAt: null,
        leadClosureReportedAt: null,
      });
      void reportResolvedConversation(remoteJid, pergunta, finalReply, [...storedHistory, ...entries]);
    } else {
      // NAO grava como se tivesse enviado: o cliente nao recebeu nada no WhatsApp.
      // Acende a bolinha para um humano ver e responder manualmente.
      console.error("[BOT] Falha ao entregar resposta no WhatsApp:", sent.error);
      for (const text of deliveredTexts) {
        await conv.addMessage(remoteJid, { from: "bot", text });
      }
      await conv.addMessage(remoteJid, {
        from: "bot",
        text: `⚠️ Falha ao enviar esta resposta pelo WhatsApp (${sent.error}). Resposta pronta: ${reply}`,
        incUnread: true,
      });
    }
  } catch (err) {
    lastError =
      err?.response?.data?.detail ||
      err?.response?.data ||
      err?.message ||
      String(err);
    await notifyReplyFailure(remoteJid, String(lastError).slice(0, 200), "Desculpe, ocorreu um erro ao buscar a resposta.");
  }
}

// Fila de mensagens por contato aguardando resposta. Cada mensagem nova reinicia
// o timer; quando o cliente para de mandar, o lote inteiro vira UMA pergunta.
const pendingReplies = new Map(); // jid -> { texts: [], timer, processing, scheduleVersion }
const BACKEND_HISTORY_MESSAGES = Math.max(
  10,
  Math.min(80, Number(process.env.BACKEND_HISTORY_MESSAGES || 50))
);

async function configuredReplyWindowMs() {
  try {
    const cfg = await getBotConfig();
    const configured = Number(cfg.replyDelayMs);
    const value = Number.isFinite(configured) && configured > 0 ? configured : REPLY_DEBOUNCE_MS;
    return Math.min(60000, Math.max(1000, value));
  } catch {
    return Math.min(60000, Math.max(1000, REPLY_DEBOUNCE_MS));
  }
}

function scheduleFlush(jid, p) {
  if (p.timer) clearTimeout(p.timer);
  p.timer = null;
  const version = Number(p.scheduleVersion || 0) + 1;
  p.scheduleVersion = version;
  void configuredReplyWindowMs().then((delayMs) => {
    // Uma mensagem mais nova, a troca de contato ou o inicio de um processamento
    // invalida este agendamento assincrono.
    if (pendingReplies.get(jid) !== p || p.scheduleVersion !== version || p.processing || !p.texts.length) return;
    p.timer = setTimeout(() => {
      p.timer = null;
      void flushPendingReplies(jid);
    }, delayMs);
    if (LOG_LIFECYCLE) {
      console.log("[QUEUE] Janela de mensagens reiniciada:", { from: jid, aguardando: `${delayMs}ms`, total: p.texts.length });
    }
  });
}

function queueForReply(jid, message) {
  let p = pendingReplies.get(jid);
  if (!p) {
    p = { texts: [], timer: null, processing: false, scheduleVersion: 0 };
    pendingReplies.set(jid, p);
  }
  p.texts.push(message);
  scheduleFlush(jid, p);
}

async function flushPendingReplies(jid) {
  const p = pendingReplies.get(jid);
  if (!p || p.processing || !p.texts.length) return;
  p.scheduleVersion = Number(p.scheduleVersion || 0) + 1;
  p.processing = true;
  const texts = p.texts.splice(0);
  if (LOG_LIFECYCLE) console.log("[QUEUE] Processando lote:", { from: jid, mensagens: texts.length });
  try {
    // Um humano pode ter assumido a conversa enquanto o lote aguardava.
    const mode = await getContactMode(jid);
    if (mode !== "bot") {
      if (LOG_LIFECYCLE) console.log("[PAUSED] Resposta automatica impedida:", { jid, mode });
      return;
    }
    await answerWithBackend(jid, texts);
  } finally {
    p.processing = false;
    if (p.texts.length) {
      // Chegaram mensagens novas enquanto o bot respondia -> nova rodada.
      scheduleFlush(jid, p);
    } else if (!p.timer) {
      pendingReplies.delete(jid);
    }
  }
}

let inactivitySweepRunning = false;
async function processInactiveConversations() {
  if (!INACTIVITY_ENABLED || inactivitySweepRunning || !ready) return;
  inactivitySweepRunning = true;
  try {
    const conversations = await conv.listConversations();
    const now = Date.now();
    const config = await getBotConfig();
    if (config.inactivityEnabled === false) return;
    if (!withinFollowupWindow(config, now)) return;
    // Uma unica retomada antes da suspensao. Usamos a antiga configuracao da
    // segunda retomada para preservar o texto e o horario ja salvos no painel.
    const reminderAtMs = Math.max(5, Number(config.inactivitySecondMinutes || 75)) * 60 * 1000;
    const suspendAtMs = Math.max(
      Number(config.inactivitySecondMinutes || 75) + 5,
      Number(config.inactivitySuspendMinutes || 120)
    ) * 60 * 1000;
    const reminderText = inactivityReminderText(config.inactivitySecondMessage);
    for (const item of conversations) {
      const jid = item.jid;
      const awaitingSince = Number(item.awaitingClientSince || 0);
      const currentStage = Number(item.inactivityStage || 0);
      if (!jid || !awaitingSince || item.lastFrom !== "bot") continue;
      if (pendingReplies.has(jid)) continue;
      if (await getContactMode(jid) !== "bot") continue;

      // Depois da unica retomada, a suspensao e exclusivamente interna. Se o
      // CRM ainda nao confirmou o fechamento, repetimos apenas o evento.
      if (currentStage >= 3) {
        if (!item.leadClosureReportedAt) {
          const reported = await reportInactivityStage(jid, item.phone, 3);
          if (reported) {
            await conv.setStatus(jid, "bot", { leadClosureReportedAt: Date.now() });
          }
        }
        continue;
      }

      const lastFollowupAt = Number(item.inactivityLastSentAt || 0);
      const nextStage = nextInactivityStage({
        currentStage,
        awaitingSince,
        now,
        reminderAtMs,
        suspendAtMs,
      });
      if (!nextStage) continue;

      // Rele o estado antes de enviar para nao lembrar um contato que acabou
      // de responder enquanto a varredura percorria a lista.
      const fresh = await conv.getConversation(jid);
      if (!fresh
        || Number(fresh.awaitingClientSince || 0) !== awaitingSince
        || Number(fresh.inactivityStage || 0) !== currentStage
        || Number(fresh.inactivityLastSentAt || 0) !== lastFollowupAt
        || fresh.lastFrom !== "bot") continue;

      const freshMessages = await conv.getMessages(jid);
      const lastClient = [...freshMessages].reverse().find((message) => message?.from === "client");
      if (lastClient && isCustomerDeferringDecision(lastClient.text)) {
        await conv.setStatus(jid, "bot", {
          awaitingClientSince: null,
          inactivityStage: 0,
          inactivityLastSentAt: null,
          suspendedAt: null,
        });
        void reportResolvedConversation(jid, lastClient.text, fresh.lastMessage, freshMessages, fresh.phone || item.phone);
        if (LOG_LIFECYCLE) console.log("[INACTIVITY] Retomada cancelada por decisao do cliente:", { jid });
        continue;
      }

      if (!shouldSendInactivityMessage(nextStage)) {
        await conv.setStatus(jid, "bot", {
          inactivityStage: 3,
          awaitingClientSince: awaitingSince,
          suspendedAt: Date.now(),
          leadClosureReportedAt: null,
          unread: 0,
        });
        const reported = await reportInactivityStage(jid, fresh.phone || item.phone, 3);
        if (reported) {
          await conv.setStatus(jid, "bot", { leadClosureReportedAt: Date.now() });
        }
        if (LOG_LIFECYCLE) console.log("[INACTIVITY] Atendimento suspenso internamente:", { jid });
        continue;
      }

      const requestId = `inactivity:${awaitingSince}:${nextStage}`;
      const sent = await sendRecordedText(jid, reminderText, "bot", requestId, [], fresh.phone || item.phone);
      if (!sent.ok) {
        if (LOG_LIFECYCLE) console.warn("[INACTIVITY] Lembrete nao enviado:", { jid, stage: nextStage, error: sent.error });
        continue;
      }
      await conv.setStatus(jid, "bot", {
        inactivityStage: nextStage,
        awaitingClientSince: awaitingSince,
        inactivityLastSentAt: Date.now(),
        suspendedAt: null,
        leadClosureReportedAt: null,
        unread: 0,
      });
      await reportInactivityStage(jid, fresh.phone || item.phone, nextStage);
      if (LOG_LIFECYCLE) console.log("[INACTIVITY] Etapa enviada:", { jid, stage: nextStage });
    }
  } catch (error) {
    console.error("[INACTIVITY] Falha na varredura:", error?.message || error);
  } finally {
    inactivitySweepRunning = false;
  }
}

// ----- Recuperacao de sessao Signal corrompida ("Bad MAC") -----
// Quando o registro de sessao guardado sai de sincronia com o ratchet do
// remetente, TODA mensagem daquele contato falha a decifragem, para sempre: o
// Baileys tenta de novo com o MESMO registro quebrado e nunca converge. A saida
// e apagar o registro -- ai o par manda um `pkmsg` e a sessao e renegociada do
// zero. `creds` continua intacto, entao ninguem precisa reescanear o QR.
// Tolerante a renomeacao no WAProto: o valor do enum e estavel (2).
const CIPHERTEXT_STUB = proto?.WebMessageInfo?.StubType?.CIPHERTEXT ?? 2;
const signalUser = (jid) => String(jid || "").split("@")[0].split(":")[0];

// Falhas de decifragem por contato + trava para nao resetar em duplicidade.
const decryptFailures = new Map(); // user -> { count, firstAt, resetAt }
const DECRYPT_FAIL_THRESHOLD = envNumber("DECRYPT_FAIL_THRESHOLD", 3);
// Nao reseta a mesma sessao repetidamente: apos um reset, o par precisa de um
// tempo para mandar o pkmsg novo.
const DECRYPT_RESET_COOLDOWN_MS = envNumber("DECRYPT_RESET_COOLDOWN_MS", 120000);

// Invalida as sessoes de `user` (ou TODAS quando omitido) passando por
// keys.set(null): isso limpa o cache em memoria do Baileys E o armazenamento.
async function resetSignalSessions(user) {
  if (!authKeys || !listSessionIdsFn) return 0;
  const ids = await listSessionIdsFn(user);
  if (!ids.length) return 0;
  const session = {};
  for (const id of ids) session[id] = null;
  await authKeys.set({ session });
  console.warn("[WA] Sessoes Signal invalidadas (renegociacao automatica):", { user: user || "TODAS", total: ids.length });
  return ids.length;
}

async function handleDecryptFailure(msg) {
  const jid = msg?.key?.remoteJid || null;
  // Em grupo quem cifra e o participante, nao o grupo.
  const peer = msg?.key?.participant || jid;
  const user = signalUser(peer);
  if (!user) return;

  // Chega aqui sem passar por handleIncomingMessage: registra a atividade para
  // o painel nao parecer parado durante uma tempestade de falha de decifragem.
  lastEventAt = new Date().toISOString();
  lastEventFrom = jid;
  lastEventType = "decrypt_failed";
  lastEventFromMe = !!msg?.key?.fromMe;

  // "Bad MAC" = sessao dessincronizada. "Key used already or never filled" =
  // contador do ratchet fora de ordem (mensagem repetida ou pulada).
  const motivo = String(msg?.messageStubParameters?.[0] || "desconhecido").slice(0, 120);

  const now = Date.now();
  let f = decryptFailures.get(user);
  if (!f || now - f.firstAt > 5 * 60 * 1000) {
    f = { count: 0, firstAt: now, resetAt: 0 };
    decryptFailures.set(user, f);
  }
  if (decryptFailures.size > 500) {
    for (const [k, v] of decryptFailures) {
      if (now - v.firstAt > 5 * 60 * 1000) decryptFailures.delete(k);
    }
  }
  f.count += 1;
  f.motivo = motivo;
  const isSelf = connectedNumber && user === connectedNumber;
  lastError = `falha ao decifrar mensagem de ${user}${isSelf ? " (aparelho principal)" : ""}: ${motivo}`;
  console.error("[WA] Falha ao decifrar:", { de: peer, tentativas: f.count, motivo, proprioAparelho: !!isSelf });

  if (f.count < DECRYPT_FAIL_THRESHOLD) return;
  if (now - f.resetAt < DECRYPT_RESET_COOLDOWN_MS) return;
  f.resetAt = now;
  f.count = 0;
  try {
    await resetSignalSessions(user);
  } catch (e) {
    console.error("[WA] Falha ao invalidar sessao:", e?.message || e);
  }
}

async function handleIncomingMessage(msg) {
  const remoteJid = msg?.key?.remoteJid || null;
  const fromMe = !!msg?.key?.fromMe;
  const msgId = msg?.key?.id || null;

  lastEventAt = new Date().toISOString();
  lastEventFrom = remoteJid;
  lastEventType = "messages.upsert";
  lastEventFromMe = fromMe;

  if (!remoteJid) return;

  const isStatus = remoteJid === "status@broadcast";
  const isGroup = remoteJid.endsWith("@g.us");
  const isUser = remoteJid.endsWith("@s.whatsapp.net");
  const isLidUser = remoteJid.endsWith("@lid");
  const isNewsletter = remoteJid.endsWith("@newsletter");

  // Ignore statuses and channels/newsletters by default (they are not normal customer chats).
  if (isStatus || isNewsletter) {
    if (LOG_IGNORED && !isStatus) console.log("[IGNORED]", { reason: "newsletter", from: remoteJid, id: msgId });
    return;
  }

  if (isGroup && !ALLOW_GROUPS) {
    if (LOG_IGNORED) console.log("[IGNORED]", { reason: "group_disabled", from: remoteJid, id: msgId });
    return;
  }

  // Allow only DMs (@s.whatsapp.net / @lid) and optionally groups.
  if (!isUser && !isLidUser && !isGroup) {
    if (LOG_IGNORED) console.log("[IGNORED]", { reason: "unsupported_jid", from: remoteJid, id: msgId });
    return;
  }

  if (fromMe) {
    const c = getContact(remoteJid);
    // 1) Mensagem que NOS enviamos (id conhecido) -> eco do proprio bot/envio pelo site.
    if (botSentIds.has(msgId)) {
      c.lastBotSendAt = Date.now();
      return;
    }
    // 2) fromMe logo apos o bot enviar para o mesmo contato -> eco (corrida de evento).
    if (c.lastBotSendAt && Date.now() - c.lastBotSendAt < BOT_ECHO_GRACE_MS) {
      return;
    }
    // 3) fromMe antiga (re-sincronizada pelo WhatsApp) -> nao e atendente ao vivo. Ignora.
    if (msgAgeMs(msg) > TAKEOVER_FRESH_MS) {
      if (LOG_IGNORED) console.log("[IGNORED]", { reason: "fromMe_resync", from: remoteJid, id: msgId });
      return;
    }
    if (!isRealUserMessage(msg.message)) return;
    if (seenMessageId(msgId)) return;

    // Resposta do atendente pelo proprio WhatsApp: registra na inbox, mas NAO pausa
    // o bot automaticamente. O controle de assumir/devolver e feito no painel.
    let aText = getTextFromBaileysMessage(msg.message);
    if (!aText) {
      const am = unwrapMessageContent(msg.message);
      aText = describeMedia(msg.message);
      if (am && am.audioMessage) {
        aText = "[Áudio enviado pelo atendente — conteúdo não armazenado]";
      }
    }
    if (aText) {
      await conv.addMessage(remoteJid, {
        from: "agent",
        text: aText,
      });
      await refreshHumanAutoReturn(remoteJid, { updatedBy: "human_reply" });
    }
    return;
  }

  if (seenMessageId(msgId)) {
    if (LOG_IGNORED) console.log("[IGNORED]", { reason: "duplicate", from: remoteJid, id: msgId });
    return;
  }
  if (msgId && await conv.hasMessageSource(remoteJid, msgId)) {
    if (LOG_IGNORED) console.log("[IGNORED]", { reason: "duplicate_persisted", from: remoteJid, id: msgId });
    return;
  }

  // Foto de perfil do cliente (throttle interno) -> aparece durante a sessao ativa.
  void maybeFetchPhoto(remoteJid);
  // Numero real (corrige contatos @lid que mostravam um id, nao o telefone).
  const phone = realPhone(remoteJid, msg);
  const contactName = normalizeContactName(msg.pushName);
  rememberIdentity([remoteJid], phone, contactName);
  if (phone || contactName) {
    void conv.updateMeta(remoteJid, { ...(phone ? { phone } : {}), ...(contactName ? { name: contactName } : {}) });
  }

  // Controles persistentes guardam somente o modo, nunca o conteudo da conversa.
  const contactMode = await getContactMode(remoteJid);
  const humano = contactMode === "human";
  const bloqueado = contactMode === "blocked" || contactMode === "unavailable";

  // Mensagem velha (fila acumulada durante uma queda): entra na sessao e acende
  // a bolinha para um humano ver, mas o bot NAO responde automaticamente.
  const idadeMs = msgAgeMs(msg);
  const velha = idadeMs > REPLY_MAX_AGE_MS;
  if (velha && LOG_LIFECYCLE) {
    console.log("[ANTIGA] Registrada sem resposta automatica:", {
      from: remoteJid,
      id: msgId,
      idadeMin: Math.round(idadeMs / 60000),
    });
  }
  const podeResponder = !humano && !bloqueado && !velha;
  if (IS_META_CLOUD && msgId) {
    // Na API oficial, a mesma chamada marca a mensagem como lida e, somente
    // quando o bot realmente respondera, mostra o indicador de digitacao.
    await metaCloud.markRead(msgId, { typing: podeResponder });
  }

  const text = getTextFromBaileysMessage(msg.message);
  if (!text) {
    // Audio/imagem/etc.: registra somente um marcador textual na sessao efemera.
    // Para audio, o bot orienta o cliente ao texto/site; outras midias notificam o humano.
    const media = describeMedia(msg.message);
    if (media) {
      const m = unwrapMessageContent(msg.message);
      let label = media;
      if (m && m.audioMessage) {
        // Audio nao e transcrito nem armazenado. Dados de reserva precisam ser
        // enviados por texto ou preenchidos no site oficial para evitar erros.
        label = "[Áudio recebido — conteúdo não armazenado]";
      }
      await conv.addMessage(remoteJid, {
        from: "client",
        text: label,
        name: msg.pushName,
        incUnread: humano || bloqueado || velha || Boolean(m && !m.audioMessage),
        sourceId: msgId,
        sourceTimestamp: messageTimestampMs(msg),
      });
      if (humano) await refreshHumanAutoReturn(remoteJid, { phone, name: contactName, updatedBy: "client_activity" });

      if (m && m.audioMessage && podeResponder) {
        // Orienta para texto ou para o fluxo oficial do site. Cooldown evita
        // repetir a mesma resposta quando varios audios chegam em sequencia.
        const audioConfig = await getBotConfig();
        if (audioConfig.audioNoticeEnabled === false) return;
        const audioNoticeCooldownMs = Math.max(1, Number(audioConfig.audioNoticeCooldownMinutes || 10)) * 60 * 1000;
        const audioNoticeText = String(audioConfig.audioNoticeText || AUDIO_NOTICE_TEXT);
        const c = getContact(remoteJid);
        if (Date.now() - (c.lastAudioNoticeAt || 0) >= audioNoticeCooldownMs) {
          c.lastAudioNoticeAt = Date.now();
          const noticeSent = await humanizedSend(remoteJid, audioNoticeText, { botOnly: true, cancelIfPending: true });
          if (noticeSent.ok) {
            await conv.addMessage(remoteJid, { from: "bot", text: audioNoticeText });
            await conv.setStatus(remoteJid, "bot", {
              inactivityStage: 0,
              awaitingClientSince: Date.now(),
              inactivityLastSentAt: null,
              suspendedAt: null,
              leadClosureReportedAt: null,
              unread: 0,
            });
          }
        }
      }
    }
    return;
  }

  if (LOG_INCOMING) {
    const preview = text.replace(/\s+/g, " ").slice(0, 160);
    console.log("[INCOMING]", { from: remoteJid, fromMe, id: msgId, preview });
  }

  if (phone) {
    void notifyMainBackend("/internal/agente/eventos/inbound", {
      telefone: phone,
      mensagem: text,
      messageId: msgId || `sem-id-${Date.now()}`,
    });
  } else if (LOG_LIFECYCLE) {
    console.log("[IDENTIDADE] Evento comercial adiado: telefone real ainda nao resolvido para", remoteJid);
  }

  lastMessageAt = new Date().toISOString();
  lastMessageFrom = remoteJid;

  // Notifica (bolinha) so quando precisa de humano. Se o bot vai responder, nao notifica.
  const storedMessage = await conv.addMessage(remoteJid, {
    from: "client",
    text,
    name: msg.pushName,
    incUnread: !podeResponder,
    sourceId: msgId,
    sourceTimestamp: messageTimestampMs(msg),
  });
  if (humano) await refreshHumanAutoReturn(remoteJid, { phone, name: contactName, updatedBy: "client_activity" });

  if (podeResponder && isExplicitHumanHandoffRequest(text)) {
    await handoffRequestedByCustomer(remoteJid, phone, contactName, msgId || storedMessage.id, text);
    return;
  }

  if (!podeResponder) {
    if (humano && LOG_LIFECYCLE) console.log("[PAUSED] Conversa em atendimento humano:", remoteJid);
    if (bloqueado && LOG_LIFECYCLE) console.log("[BLOCKED] Contato bloqueado; nenhuma resposta enviada:", remoteJid);
    return;
  }

  // Nao responde na hora: entra na fila e espera o cliente terminar de digitar.
  // Mensagens em sequencia sao agrupadas numa UNICA resposta (sem flood).
  queueForReply(remoteJid, { id: storedMessage.id, ts: storedMessage.ts, text });
}

async function onConnectionUpdate(update) {
  const { connection, lastDisconnect, qr } = update;

  if (qr) {
    try {
      qrCodeBase64 = await qrcode.toDataURL(qr);
    } catch (e) {
      qrCodeBase64 = "";
      lastError = e?.message || String(e);
    }
    connected = false;
    ready = false;
    lastState = "QR";
    lastStateAt = new Date().toISOString();
    if (LOG_LIFECYCLE) console.log("[WA] New QR code available.");
    if (LOG_QR_TERMINAL) qrcodeTerminal.generate(qr, { small: true });
    return;
  }

  if (connection) {
    lastState = connection;
    lastStateAt = new Date().toISOString();
    if (LOG_LIFECYCLE) console.log("[WA] Connection:", connection);
  }

  if (connection === "open") {
    connected = true;
    ready = true;
    qrRequested = false;
    resetReconnect();
    qrCodeBase64 = "";
    connectedWid = sock?.user?.id || null;
    connectedNumber = normalizeConnectedNumber(connectedWid);
    lastError = null;
    if (LOG_LIFECYCLE && connectedNumber) console.log("[WA] Connected number:", connectedNumber);
    const reconciliationTimer = setTimeout(() => void reconcileResolvedConversationsFromHistory(), 1500);
    reconciliationTimer.unref?.();
    return;
  }

  if (connection === "close") {
    connected = false;
    ready = false;
    const statusCode = lastDisconnect?.error?.output?.statusCode;
    const reason = statusCode || "unknown";
    if (LOG_LIFECYCLE) console.log("[WA] Disconnected. Reason:", reason);

    // If logged out, we must keep credentials removed and wait for a new QR.
    if (statusCode === DisconnectReason.loggedOut) {
      lastError = "logged_out";
      qrCodeBase64 = "";
      qrRequested = false;
      connectedNumber = null;
      connectedWid = null;
      resetReconnect();
      try {
        if (clearAuthFn) await clearAuthFn();
      } catch {}
      // Sem sessao agora -> startWhatsApp vai para 'idle' ate alguem pedir novo QR.
      setTimeout(() => void startWhatsApp(), 1000);
      return;
    }

    // Demais quedas: reconecta com backoff exponencial (nao martelar o WhatsApp).
    scheduleReconnect();
  }
}

async function startMetaCloud() {
  if (startInFlight) return startInFlight;
  startInFlight = (async () => {
    lastStateAt = new Date().toISOString();
    connectedNumber = metaCloud.configuredPhone || null;
    connectedWid = metaCloud.phoneNumberId || null;
    qrCodeBase64 = "";
    qrRequested = false;
    sock = null;
    if (!metaCloud.configured) {
      connected = false;
      ready = false;
      lastState = "meta_configuration_required";
      lastError = `META_CLOUD_NOT_CONFIGURED:${metaCloud.missing.join(",")}`;
      return;
    }
    lastState = "meta_checking";
    const profile = await metaCloud.probe();
    lastMetaProbeAt = new Date().toISOString();
    if (!profile.ok) {
      connected = false;
      ready = false;
      lastState = "meta_unavailable";
      lastError = profile.error || "META_CLOUD_UNAVAILABLE";
      return;
    }
    metaProfile = profile;
    connected = true;
    ready = true;
    lastState = "meta_ready";
    lastError = null;
    connectedNumber = normalizeRealPhone(profile.displayPhoneNumber) || metaCloud.configuredPhone || connectedNumber;
    if (LOG_LIFECYCLE) {
      console.log("[META] Cloud API pronta:", {
        phone: connectedNumber,
        verifiedName: profile.verifiedName,
        quality: profile.qualityRating,
      });
    }
    const reconciliationTimer = setTimeout(() => void reconcileResolvedConversationsFromHistory(), 1500);
    reconciliationTimer.unref?.();
  })().finally(() => {
    startInFlight = null;
  });
  return startInFlight;
}

async function startWhatsApp() {
  if (IS_META_CLOUD) return startMetaCloud();
  if (startInFlight) return startInFlight;

  startInFlight = (async () => {
    try {
      // Invalida a geracao anterior ANTES de derrubar o socket: handlers e
      // escritas de auth do socket velho param de valer imediatamente.
      const generation = ++socketGeneration;
      const isCurrent = () => generation === socketGeneration;

      if (sock) {
        try {
          sock.end(new Error("Restarting"));
        } catch {}
      }
      if (revokeAuthFn) {
        try {
          revokeAuthFn();
        } catch {}
        revokeAuthFn = null;
      }

      lastState = "starting";
      lastStateAt = new Date().toISOString();
      connected = false;
      ready = false;

      const authPath = path.resolve(AUTH_DIR);
      let state;
      let saveCreds;
      if (!AUTH_ON_DISK && firebaseEnabled()) {
        const fbAuth = await useFirestoreAuthState(AUTH_COLLECTION);
        state = fbAuth.state;
        saveCreds = fbAuth.saveCreds;
        clearAuthFn = fbAuth.clearAll;
        clearSessionsFn = fbAuth.clearSessions;
        listSessionIdsFn = fbAuth.listSessionIds;
        revokeAuthFn = fbAuth.revoke;
        if (LOG_LIFECYCLE) console.log("[WA] Auth state: Firestore collection", AUTH_COLLECTION);
      } else {
        const fileAuth = await useMultiFileAuthState(authPath);
        state = fileAuth.state;
        saveCreds = fileAuth.saveCreds;
        clearAuthFn = async () => {
          try {
            fs.rmSync(authPath, { recursive: true, force: true });
          } catch {}
        };
        const sessionFiles = (user) => {
          const prefix = user ? `session-${String(user).replace(/:/g, "-")}.` : "session-";
          try {
            return fs
              .readdirSync(authPath)
              .filter((f) => f.startsWith(prefix) && f.endsWith(".json"))
              .map((f) => f.slice("session-".length, -".json".length));
          } catch {
            return [];
          }
        };
        listSessionIdsFn = async (user) => sessionFiles(user);
        clearSessionsFn = async (user) => {
          const ids = sessionFiles(user);
          for (const id of ids) {
            try {
              fs.rmSync(path.join(authPath, `session-${id}.json`), { force: true });
            } catch {}
          }
          return ids.length;
        };
        revokeAuthFn = null;
        if (LOG_LIFECYCLE) console.log("[WA] Auth state: local disk", authPath);
      }

      // "Tem sessao salva" = ja pareou antes (me/account/registered). NAO depende
      // so de creds.registered, que pode ficar false mesmo com a sessao valida.
      const hasSession = !!(
        state?.creds?.registered ||
        (state?.creds?.me && state.creds.me.id) ||
        state?.creds?.account
      );
      // Sem sessao salva e ninguem pediu o QR -> fica ocioso (QR so sob demanda).
      if (!hasSession && !qrRequested) {
        sock = null;
        // Nao deixa apontando para o store do socket anterior (ja revogado).
        authKeys = null;
        connected = false;
        ready = false;
        qrCodeBase64 = "";
        lastState = "idle";
        lastStateAt = new Date().toISOString();
        if (LOG_LIFECYCLE) {
          console.log("[WA] Sem sessao salva e QR nao solicitado -> ocioso (aguardando 'Conectar' no painel).");
        }
        return;
      }

      const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

      const logger = pino({
        level: process.env.BAILEYS_LOG_LEVEL || "silent",
      });

      // SEM cache, cada decifragem virava ida e volta ao Firestore (~100-300ms).
      // O Baileys processa as mensagens recebidas em fila unica, entao essa
      // latencia se acumula: um contato com sessao quebrada gera retentativa em
      // loop, entope a fila e as mensagens dos clientes param de ser
      // processadas -- o bot fica "mudo" mesmo conectado.
      authKeys = makeCacheableSignalKeyStore(state.keys, logger);

      sock = makeWASocket({
        version,
        auth: { creds: state.creds, keys: authKeys },
        logger,
        printQRInTerminal: false,
        browser: ["Atom Chatbot", "Chrome", "1.0.0"],
        syncFullHistory: false,
        markOnlineOnConnect: true,
        generateHighQualityLinkPreview: true,
      });

      sock.ev.on("creds.update", () => {
        if (isCurrent()) void saveCreds();
      });
      sock.ev.on("connection.update", (u) => {
        if (isCurrent()) void onConnectionUpdate(u);
      });
      sock.ev.on("call", (calls) => {
        if (isCurrent()) void handleCall(calls);
      });
      sock.ev.on("messages.update", (updates) => {
        if (isCurrent()) handleMessageStatusUpdate(updates);
      });
      sock.ev.on("chats.phoneNumberShare", ({ lid, jid }) => {
        if (isCurrent()) rememberIdentity([lid, jid], phoneFromJid(jid), knownNames.get(lid));
      });
      sock.ev.on("contacts.upsert", (items) => {
        if (isCurrent()) for (const item of items || []) rememberContact(item);
      });
      sock.ev.on("contacts.update", (items) => {
        if (isCurrent()) for (const item of items || []) rememberContact(item);
      });
      sock.ev.on("messaging-history.set", ({ contacts: historyContacts }) => {
        if (isCurrent()) for (const item of historyContacts || []) rememberContact(item);
      });

      sock.ev.on("messages.upsert", async (upsert) => {
        if (!isCurrent()) return;
        if (!upsert?.messages?.length) return;
        // NAO filtra por upsert.type. Quando existe fila acumulada no WhatsApp,
        // ate a mensagem RECEM-ENVIADA chega marcada como "append" -- descartar
        // por tipo fazia a mensagem sumir sem UMA linha de log sequer, que foi
        // exatamente o sintoma de "mando msg e nao aparece nada". Quem decide
        // se responde e a IDADE da mensagem, dentro de handleIncomingMessage.
        if (LOG_LIFECYCLE) {
          console.log("[UPSERT]", { tipo: upsert.type || "(sem tipo)", qtd: upsert.messages.length });
        }
        for (const msg of upsert.messages) {
          try {
            // Falha de decifragem: trata e nao segue adiante (nao ha conteudo).
            if (msg.messageStubType === CIPHERTEXT_STUB) {
              if (msg?.key?.remoteJid !== "status@broadcast") await handleDecryptFailure(msg);
              continue;
            }
            await handleIncomingMessage(msg);
          } catch (e) {
            const msgErr = e?.message || String(e);
            lastError = msgErr;
            console.error("[BOT] Error processing message:", msgErr);
          }
        }
      });
    } catch (e) {
      const msg = e?.message || String(e);
      lastError = msg;
      ready = false;
      connected = false;
      console.error("[WA] Failed to start:", msg);
      scheduleReconnect();
    }
  })().finally(() => {
    startInFlight = null;
  });

  return startInFlight;
}

function resetMemoryState() {
  qrCodeBase64 = "";
  qrRequested = false;
  connected = false;
  ready = false;
  lastMessageAt = null;
  lastMessageFrom = null;
  lastError = null;
  lastState = null;
  lastStateAt = null;
  connectedNumber = null;
  connectedWid = null;
  lastEventAt = null;
  lastEventFrom = null;
  lastEventType = null;
  lastEventFromMe = null;
  lastReplyAt = null;
  lastReplyTo = null;
  lastReplyPreview = null;
  lastReplyError = null;
  lastMediaDelivery = null;
  lastWebhookAt = null;
  lastWebhookStatus = null;
  metaProfile = null;
  lastMetaProbeAt = null;
  recentMessageIds.clear();
  decryptFailures.clear();
  knownPhones.clear();
}

// Endpoints públicos exigidos pela Meta. O POST só é aceito quando a assinatura
// HMAC do corpo cru corresponde ao App Secret configurado.
app.get("/webhooks/whatsapp", (req, res) => {
  // Permite validar o callback antes do corte. Enquanto o provedor ainda for
  // Baileys, eventos assinados sao confirmados, mas nao sao processados.
  if (!metaCloud.verifyWebhookQuery(req.query)) {
    res.sendStatus(403);
    return;
  }
  res.status(200).send(String(req.query?.["hub.challenge"] || ""));
});

app.post("/webhooks/whatsapp", async (req, res) => {
  if (!metaCloud.verifySignature(req.rawBody, req.headers["x-hub-signature-256"])) {
    res.sendStatus(401);
    return;
  }
  // A Meta precisa receber 200 rapidamente. O processamento continua de forma
  // assíncrona e a deduplicação por wamid protege contra reentregas do webhook.
  res.sendStatus(200);
  if (!IS_META_CLOUD) return;
  void handleMetaWebhookPayload(req.body).catch((error) => {
    lastError = error?.message || String(error);
    console.error("[META] Falha ao processar webhook:", lastError);
  });
});

// Pagina temporaria de onboarding da API oficial. O numero que ja esta no
// WhatsApp Business precisa entrar pelo Embedded Signup com o featureType de
// coexistencia; o formulario comum de "Adicionar numero" tenta migrar a conta
// e desativa o aplicativo do celular. Nenhum token ou conversa e persistido
// por esta pagina: ela apenas abre o fluxo oficial da Meta e mostra os IDs
// publicos retornados ao fim da vinculacao.
app.get("/meta/embedded-signup", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Conectar WhatsApp oficial | Fazenda Vagafogo</title>
  <style>
    :root { color-scheme: light; font-family: Inter, system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f3f8f6; color: #10352a; }
    main { width: min(620px, calc(100% - 32px)); padding: 32px; border: 1px solid #d6e5df; border-radius: 20px; background: #fff; box-shadow: 0 18px 60px #163d2c1a; }
    h1 { margin: 0 0 10px; font-size: clamp(24px, 5vw, 36px); }
    p { line-height: 1.55; }
    button { border: 0; border-radius: 12px; padding: 14px 20px; background: #147c55; color: #fff; font: inherit; font-weight: 700; cursor: pointer; }
    button:disabled { opacity: .55; cursor: wait; }
    #status { margin-top: 20px; padding: 14px; border-radius: 12px; background: #edf6f2; white-space: pre-wrap; }
    .ok { background: #e1f7e9 !important; color: #0a5b31; }
    .error { background: #fff0f0 !important; color: #8a2020; }
    .muted { color: #567269; font-size: 14px; }
  </style>
</head>
<body>
  <main>
    <h1>WhatsApp oficial</h1>
    <p>Conecte o WhatsApp Business da Fazenda Vagafogo à API oficial sem desativar o aplicativo do celular.</p>
    <p class="muted">Mantenha o celular principal por perto. A Meta poderá solicitar um código ou a leitura de um QR Code no WhatsApp Business.</p>
    <button id="connect" type="button" disabled>Carregando Meta…</button>
    <div id="status" role="status">Aguardando o SDK oficial da Meta.</div>
  </main>
  <script>
    const APP_ID = "1132597539120624";
    const CONFIG_ID = "1099409485807823";
    const statusEl = document.getElementById("status");
    const connectButton = document.getElementById("connect");
    let sessionFinished = false;

    function setStatus(message, type) {
      statusEl.textContent = message;
      statusEl.className = type || "";
    }

    window.addEventListener("message", (event) => {
      if (event.origin !== "https://www.facebook.com" && event.origin !== "https://web.facebook.com") return;
      let data = event.data;
      if (typeof data === "string") {
        try { data = JSON.parse(data); } catch (_) { return; }
      }
      if (!data || data.type !== "WA_EMBEDDED_SIGNUP") return;
      if (data.event === "FINISH" || data.event === "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING") {
        sessionFinished = true;
        const ids = data.data || {};
        const details = [
          ids.waba_id && "Conta WhatsApp: " + ids.waba_id,
          ids.phone_number_id && "ID do telefone: " + ids.phone_number_id,
          ids.business_id && "Empresa: " + ids.business_id,
        ].filter(Boolean).join("\\n");
        setStatus("Conexão concluída com sucesso." + (details ? "\\n\\n" + details : ""), "ok");
      } else if (data.event === "CANCEL") {
        setStatus("Conexão cancelada. Nenhuma alteração adicional foi feita.", "error");
      } else if (data.event === "ERROR") {
        setStatus("A Meta não concluiu a conexão. Revise a mensagem exibida no fluxo e tente novamente.", "error");
      }
    });

    window.fbAsyncInit = function () {
      FB.init({ appId: APP_ID, cookie: true, xfbml: false, version: "v26.0" });
      connectButton.disabled = false;
      connectButton.textContent = "Conectar WhatsApp Business";
      setStatus("Pronto para iniciar a conexão oficial.");
    };

    connectButton.addEventListener("click", () => {
      connectButton.disabled = true;
      setStatus("Abrindo o cadastro oficial da Meta…");
      FB.login((response) => {
        connectButton.disabled = false;
        if (!response || !response.authResponse) {
          if (!sessionFinished) setStatus("A autorização não foi concluída.", "error");
          return;
        }
        if (!sessionFinished) setStatus("Autorização recebida. Conclua as etapas abertas pela Meta.");
      }, {
        config_id: CONFIG_ID,
        response_type: "code",
        override_default_response_type: true,
        extras: {
          setup: {},
          featureType: "whatsapp_business_app_onboarding",
          sessionInfoVersion: "3"
        }
      });
    });
  </script>
  <script async defer crossorigin="anonymous" src="https://connect.facebook.net/pt_BR/sdk.js"></script>
</body>
</html>`);
});

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "bot",
    build: BUILD,
    startedAt: STARTED_AT,
    uptimeSec: Math.round(process.uptime()),
    provider: metaCloud.provider,
    connected,
    ready,
    lastState,
    lastStateAt,
  });
});

app.get("/api/whatsapp/status", requireUserOrService, (req, res) => {
  res.json({
    build: BUILD,
    provider: metaCloud.provider,
    providerLabel: IS_META_CLOUD ? "WhatsApp Cloud API oficial" : "WhatsApp Web / Baileys",
    startedAt: STARTED_AT,
    uptimeSec: Math.round(process.uptime()),
    connected,
    ready,
    lastState,
    lastStateAt,
    lastMessageAt,
    lastMessageFrom,
    lastError,
    connectedNumber,
    connectedWid,
    lastEventAt,
    lastEventFrom,
    lastEventType,
    lastEventFromMe,
    lastReplyAt,
    lastReplyTo,
    lastReplyPreview,
    lastReplyError,
    lastMediaDelivery,
    lastWebhookAt,
    lastWebhookStatus,
    lastMetaProbeAt,
    meta: IS_META_CLOUD ? {
      configured: metaCloud.configured,
      missing: metaCloud.missing,
      phoneNumberId: metaCloud.phoneNumberId || null,
      businessAccountId: metaCloud.businessAccountId || null,
      webhookPath: "/webhooks/whatsapp",
      verifiedName: metaProfile?.verifiedName || null,
      qualityRating: metaProfile?.qualityRating || null,
      verificationStatus: metaProfile?.verificationStatus || null,
      throughput: metaProfile?.throughput || null,
    } : null,
    handover: { modo: "manual", bloqueioPorContato: true },
    contactControls: {
      ready: contactModesLoaded && !contactModesLoadError,
      lastError: contactModesLoadError?.message || null,
    },
    privacy: {
      conversationStorage: "temporary_firestore",
      ttlSeconds: Math.max(15 * 60, Number(process.env.ACTIVE_SESSION_TTL_SECONDS || 7 * 24 * 60 * 60)),
      firestoreMessages: true,
      mediaBinariesStored: false,
    },
    // Contatos cuja sessao Signal esta falhando agora (diagnostico de "Bad MAC").
    decryptFailures: [...decryptFailures.entries()]
      .filter(([, f]) => f.count > 0)
      .map(([user, f]) => ({ user, count: f.count, motivo: f.motivo || null, since: new Date(f.firstAt).toISOString() })),
  });
});

app.get("/api/whatsapp/templates", requireUserOrService, async (_req, res) => {
  if (!IS_META_CLOUD) {
    res.json({ provider: "baileys", templates: [] });
    return;
  }
  try {
    res.json({ provider: "meta_cloud", templates: await metaCloud.listTemplates() });
  } catch (error) {
    res.status(503).json({ ok: false, error: error?.message || String(error) });
  }
});

// Enviar mensagem pelo site (atendente). Assume a conversa (status humano).
app.post("/api/whatsapp/send", requireService, async (req, res) => {
  try {
    const jid = stripQuotes((req.body && req.body.jid) || "");
    const text = String((req.body && req.body.text) || "").trim();
    const requestId = String((req.body && req.body.requestId) || "").trim().slice(0, 160);
    if (!jid || !text) {
      return res.status(400).json({ ok: false, error: "jid e text sao obrigatorios" });
    }
    if (!ready || (!IS_META_CLOUD && !sock)) {
      return res.status(409).json({ ok: false, error: "WhatsApp nao conectado" });
    }
    const sent = await sendRecordedText(jid, text, "agent", requestId);
    if (!sent.ok) {
      return res.status(502).json({ ok: false, error: sent.error });
    }
    await setContactMode(jid, "human", {
      phone: req.body?.phone || knownPhones.get(jid) || phoneFromJid(jid),
      name: req.body?.name || knownNames.get(jid),
      reason: "manual_reply",
      updatedBy: "panel_reply",
    });
    res.json({ ok: true, messageId: sent.messageId || null, duplicate: sent.duplicate === true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// Envio transacional/campanha pelo backend principal. Nao assume atendimento
// humano e respeita a lista de bloqueio do agente.
app.post("/api/whatsapp/campaign-send", requireService, async (req, res) => {
  const rawPhone = stripQuotes((req.body && req.body.phone) || "").replace(/\D/g, "");
  const text = String((req.body && req.body.text) || "").trim();
  const media = req.body?.media;
  const template = req.body?.template;
  if (!rawPhone || !text) return res.status(400).json({ ok: false, error: "phone e text sao obrigatorios" });
  if (!ready || (!IS_META_CLOUD && !sock)) return res.status(409).json({ ok: false, error: "WhatsApp nao conectado" });
  const target = await resolveOutboundContact(rawPhone);
  if (target.controlsUnavailable) return res.status(503).json({ ok: false, error: "CONTACT_CONTROLS_UNAVAILABLE" });
  if (target.blocked) return res.status(409).json({ ok: false, error: "CONTACT_BLOCKED" });
  const jid = target.jid;
  if (IS_META_CLOUD && !template) {
    return res.status(400).json({ ok: false, error: "META_MARKETING_TEMPLATE_REQUIRED" });
  }
  const sent = IS_META_CLOUD
    ? await safeSendTemplate(jid, template, media)
    : media?.dataUrl ? await safeSendImage(jid, media, text) : await safeSendText(jid, text);
  if (!sent.ok) return res.status(sent.error === "CONTACT_BLOCKED" ? 409 : 502).json(sent);
  return res.json({
    ok: true,
    jid,
    provider: metaCloud.provider,
    messageId: sent.messageId || null,
    templateName: sent.templateName || null,
    category: sent.category || null,
    mediaSent: Boolean(media?.dataUrl),
  });
});

// Mensagens operacionais do sistema principal (por exemplo, PIX confirmado).
// Usa o mesmo bloqueio por contato, mas nao altera modo nem historico.
app.post("/api/whatsapp/transactional-send", requireService, async (req, res) => {
  const rawPhone = stripQuotes((req.body && req.body.phone) || "").replace(/\D/g, "");
  const text = String((req.body && req.body.text) || "").trim();
  const requestId = String((req.body && req.body.requestId) || "").trim().slice(0, 160);
  const contactName = normalizeContactName(req.body?.contactName);
  const template = req.body?.template;
  if (!rawPhone || !text) return res.status(400).json({ ok: false, error: "phone e text sao obrigatorios" });
  if (!ready || (!IS_META_CLOUD && !sock)) return res.status(409).json({ ok: false, error: "WhatsApp nao conectado" });
  const target = await resolveOutboundContact(rawPhone);
  if (target.controlsUnavailable) return res.status(503).json({ ok: false, error: "CONTACT_CONTROLS_UNAVAILABLE" });
  if (target.blocked) return res.status(409).json({ ok: false, error: "CONTACT_BLOCKED" });
  const jid = target.jid;
  rememberIdentity(target.aliases, rawPhone, contactName);
  const sent = await sendRecordedText(
    jid,
    text,
    "bot",
    requestId,
    target.aliases,
    rawPhone,
    template ? { template, media: req.body?.media } : {},
  );
  if (!sent.ok) return res.status(sent.error === "CONTACT_BLOCKED" ? 409 : 502).json(sent);
  return res.json({
    ok: true,
    jid,
    provider: metaCloud.provider,
    messageId: sent.messageId || null,
    templateName: sent.templateName || null,
    category: sent.category || null,
    duplicate: sent.duplicate === true,
  });
});

// Envio de teste nao altera o modo do contato.
app.post("/api/whatsapp/test", requireService, async (req, res) => {
  const rawPhone = stripQuotes((req.body && req.body.phone) || "").replace(/\D/g, "");
  const text = String((req.body && req.body.text) || "").trim();
  const template = req.body?.template;
  if (!rawPhone || !text) return res.status(400).json({ ok: false, error: "phone e text sao obrigatorios" });
  if (!ready || (!IS_META_CLOUD && !sock)) return res.status(409).json({ ok: false, error: "WhatsApp nao conectado" });
  const target = await resolveOutboundContact(rawPhone);
  if (target.controlsUnavailable) return res.status(503).json({ ok: false, error: "CONTACT_CONTROLS_UNAVAILABLE" });
  if (target.blocked) return res.status(409).json({ ok: false, error: "CONTACT_BLOCKED" });
  const jid = target.jid;
  const sent = IS_META_CLOUD && template
    ? await safeSendTemplate(jid, template, req.body?.media)
    : await safeSendText(jid, text);
  if (!sent.ok) return res.status(sent.error === "CONTACT_BLOCKED" ? 409 : 502).json(sent);
  return res.json({ ok: true, jid });
});

app.get("/api/contacts", requireUserOrService, async (_req, res) => {
  try {
    await ensureContactModesLoaded();
  } catch (error) {
    return res.status(503).json({ ok: false, error: error?.message || "CONTACT_CONTROLS_UNAVAILABLE" });
  }
  let active = await conv.listConversations();
  if (await reconcileConversationAliases(active)) active = await conv.listConversations();
  const byJid = new Map(active.map((item) => [item.jid, {
    ...item,
    name: normalizeContactName(item.name),
  }]));
  for (const [jid, control] of contactModes) {
    const current = byJid.get(jid);
    const currentName = normalizeContactName(current?.name);
    const rememberedName = normalizeContactName(knownNames.get(jid));
    const controlName = normalizeContactName(control.name);
    byJid.set(jid, {
      ...(current || { id: String(jid).replace(/\//g, "__").replace(/:/g, "-"), jid }),
      status: control.mode,
      mode: control.mode,
      phone: current?.phone || knownPhones.get(jid) || control.phone || phoneFromJid(jid) || "",
      name: currentName || rememberedName || controlName || null,
      blockReason: control.reason || null,
      controlUpdatedAt: control.updatedAt || null,
    });
  }
  res.json({ contacts: [...byJid.values()].sort((a, b) => (b.lastMessageAt || b.controlUpdatedAt || 0) - (a.lastMessageAt || a.controlUpdatedAt || 0)) });
});

app.get("/api/contacts/:jid/messages", requireUserOrService, async (req, res) => {
  res.json({ messages: await conv.getMessages(req.params.jid, Number(req.query.after || 0)) });
});

app.post("/api/contacts/:jid/read", requireUserOrService, async (req, res) => {
  res.json({ ok: await conv.markRead(req.params.jid) });
});

app.post("/api/contacts/:jid/reprocess", requireUserOrService, async (req, res) => {
  const jid = String(req.params.jid || "").trim();
  if (!jid || !ready) {
    return res.status(503).json({ ok: false, error: ready ? "INVALID_CONTACT" : "WHATSAPP_NOT_READY" });
  }
  const mode = await getContactMode(jid);
  if (mode !== "bot") {
    return res.status(409).json({ ok: false, error: "CONTACT_NOT_IN_BOT_MODE" });
  }
  if (pendingReplies.has(jid)) {
    return res.status(202).json({ ok: true, queued: true, alreadyPending: true });
  }
  const messages = await conv.getMessages(jid);
  const trailing = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.from !== "client") break;
    const text = String(message.text || "").trim();
    if (text) trailing.unshift({ id: message.id, ts: message.ts, text });
  }
  const requestedLimit = Math.max(1, Math.min(10, Number(req.body?.limit || 2)));
  const selected = trailing.slice(-requestedLimit);
  if (!selected.length) {
    return res.status(409).json({ ok: false, error: "NO_UNANSWERED_CLIENT_MESSAGES" });
  }
  selected.forEach((message) => queueForReply(jid, message));
  res.status(202).json({ ok: true, queued: true, messages: selected.length });
});

app.post("/api/contacts/:jid/mode", requireUserOrService, async (req, res) => {
  try {
    const mode = String(req.body?.mode || "").trim().toLowerCase();
    if (!["bot", "human", "blocked"].includes(mode)) {
      return res.status(400).json({ ok: false, error: "mode deve ser bot, human ou blocked" });
    }
    const saved = await setContactMode(req.params.jid, mode, {
      phone: req.body?.phone,
      name: req.body?.name,
      reason: req.body?.reason,
      updatedBy: req.body?.updatedBy,
    });
    res.json({ ok: true, control: saved });
  } catch (error) {
    res.status(500).json({ ok: false, error: error?.message || String(error) });
  }
});

app.delete("/api/contacts/:jid/session", requireUserOrService, async (req, res) => {
  const pending = pendingReplies.get(req.params.jid);
  if (pending?.timer) clearTimeout(pending.timer);
  pendingReplies.delete(req.params.jid);
  res.json({ ok: await conv.remove(req.params.jid) });
});

app.get("/api/whatsapp/qrcode", requireUserOrService, async (req, res) => {
  if (IS_META_CLOUD) {
    res.status(409).json({
      ok: false,
      provider: "meta_cloud",
      error: "OFFICIAL_API_NO_QR_REQUIRED",
      message: "A API oficial usa token e webhook; nao existe leitura de QR code.",
    });
    return;
  }
  if (ready) {
    res.status(400).json({ message: "Ja conectado." });
    return;
  }
  if (qrCodeBase64) {
    res.json({ qrCode: qrCodeBase64 });
    return;
  }

  // Pedido explicito de QR: libera a conexao e inicia (gera o QR sob demanda).
  qrRequested = true;
  void startWhatsApp();
  res.status(202).json({ message: "Gerando QR code, aguarde..." });
});

// Renegocia as sessoes Signal SEM deslogar: apaga so os registros "session-*"
// e preserva `creds`. Use quando os logs enchem de "Bad MAC" / "Failed to
// decrypt message with any known session" e o bot para de receber mensagens.
// Body opcional: { jid: "5562...@s.whatsapp.net" } para resetar um contato so.
app.post("/api/whatsapp/reset-sessions", requireUserOrService, async (req, res) => {
  if (IS_META_CLOUD) {
    return res.status(409).json({
      ok: false,
      provider: "meta_cloud",
      error: "OFFICIAL_API_HAS_NO_SIGNAL_SESSIONS",
    });
  }
  try {
    const jid = stripQuotes((req.body && req.body.jid) || "");
    const user = jid ? signalUser(jid) : undefined;
    // Preferir keys.set(null): limpa o cache em memoria do Baileys junto. Se o
    // socket ainda nao subiu, cai no apagamento direto do armazenamento.
    let total = 0;
    if (authKeys && listSessionIdsFn) {
      total = await resetSignalSessions(user);
    } else if (clearSessionsFn) {
      total = await clearSessionsFn(user);
    } else {
      return res.status(409).json({ ok: false, error: "Auth state nao inicializado" });
    }
    decryptFailures.clear();
    res.json({
      ok: true,
      sessoesRemovidas: total,
      escopo: user || "todas",
      message: "Sessoes Signal apagadas. Sao renegociadas sozinhas na proxima mensagem; o QR continua valido.",
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/whatsapp/logout", requireUserOrService, async (req, res) => {
  if (IS_META_CLOUD) {
    return res.status(409).json({
      ok: false,
      provider: "meta_cloud",
      error: "OFFICIAL_API_CREDENTIALS_MANAGED_BY_META",
    });
  }
  try {
    if (!sock) return res.status(500).json({ ok: false, error: "Socket not initialized" });
    await sock.logout();
    resetMemoryState();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  } finally {
    setTimeout(() => void startWhatsApp(), 500);
  }
});

app.post("/api/whatsapp/reset", requireUserOrService, async (req, res) => {
  if (IS_META_CLOUD) {
    return res.status(409).json({
      ok: false,
      provider: "meta_cloud",
      error: "OFFICIAL_API_CREDENTIALS_MANAGED_BY_META",
    });
  }
  try {
    if (sock) {
      try {
        sock.end(new Error("Reset"));
      } catch {}
    }
    resetMemoryState();
    try {
      if (clearAuthFn) await clearAuthFn();
    } catch {}
    res.json({ ok: true, message: "Sessao resetada. Novo QR sera gerado." });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  } finally {
    setTimeout(() => void startWhatsApp(), 500);
  }
});

process.on("unhandledRejection", (reason) => {
  const msg = reason?.message || String(reason);
  lastError = msg;
  console.error("[BOT] UnhandledRejection:", msg);
});

process.on("uncaughtException", (err) => {
  const msg = err?.message || String(err);
  lastError = msg;
  console.error("[BOT] UncaughtException:", msg);
});

// Encerramento limpo (Railway manda SIGTERM em todo redeploy/restart). Sem
// isso, o processo podia ser morto NO MEIO de uma reconexao com o WhatsApp,
// deixando a sessao em estado inconsistente e causando "conexao substituida"
// (reason 440) / mensagens que o Baileys reporta como enviadas mas nunca
// chegam ao destinatario.
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[BOT] Recebido ${signal}, fechando conexao do WhatsApp antes de sair...`);
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    if (sock) sock.end(new Error("Shutting down"));
  } catch {}
  setTimeout(() => process.exit(0), 300);
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

app.listen(PORT, () => {
  console.log(`[BOT] HTTP listening on :${PORT}`);
  void conv.hydrate();
  const conversationPurgeTimer = setInterval(() => void conv.purgeExpired(), 60 * 60 * 1000);
  conversationPurgeTimer.unref?.();
  const inactivityTimer = setInterval(() => void processInactiveConversations(), INACTIVITY_SWEEP_MS);
  inactivityTimer.unref?.();
  const humanAutoReturnTimer = setInterval(() => void processHumanAutoReturns(), 30_000);
  humanAutoReturnTimer.unref?.();
  void ensureContactModesLoaded().catch((error) => {
    console.error("[contact-controls] Indisponivel; envios permanecerao bloqueados ate recuperar:", error?.message || error);
  });
  void processHumanAutoReturns();
  void startWhatsApp();
});
