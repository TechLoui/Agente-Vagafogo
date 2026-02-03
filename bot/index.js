const express = require("express");
const cors = require("cors");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const qrcode = require("qrcode");
const qrcodeTerminal = require("qrcode-terminal");
const pino = require("pino");
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} = require("@whiskeysockets/baileys");

require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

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
  const n = Number(raw);
  return Number.isFinite(n) ? n : defaultValue;
}

const PORT = envNumber("PORT", 8080);
const BACKEND_URL = stripQuotes(process.env.BACKEND_URL || "");
const BACKEND_TIMEOUT_MS = envNumber("BACKEND_TIMEOUT_MS", 15000);
const LOG_INCOMING = envFlag("LOG_INCOMING", true);
const LOG_LIFECYCLE = envFlag("LOG_LIFECYCLE", true);
const LOG_IGNORED = envFlag("LOG_IGNORED", false);
const ALLOW_GROUPS = envFlag("ALLOW_GROUPS", false);
const ALLOW_FROM_ME = envFlag("ALLOW_FROM_ME", false);
const AUTH_DIR = stripQuotes(process.env.AUTH_DIR || ".baileys_auth") || ".baileys_auth";

const axiosClient = axios.create({ timeout: BACKEND_TIMEOUT_MS });

let sock = null;
let startInFlight = null;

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

async function safeSendText(remoteJid, text) {
  if (!sock) throw new Error("WhatsApp socket not initialized");
  if (!text) return;
  try {
    await sock.sendMessage(remoteJid, { text }, { timeoutMs: 20_000 });
    lastReplyAt = new Date().toISOString();
    lastReplyTo = remoteJid;
    lastReplyPreview = String(text).replace(/\s+/g, " ").slice(0, 160);
    lastReplyError = null;
  } catch (e) {
    const msg = e?.message || String(e);
    lastError = `sendMessage failed: ${msg}`;
    lastReplyError = msg;
    console.error("[WA] sendMessage failed:", msg);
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

  if (fromMe && !ALLOW_FROM_ME) {
    if (LOG_IGNORED) console.log("[IGNORED]", { reason: "from_me", from: remoteJid, id: msgId });
    return;
  }

  if (seenMessageId(msgId)) {
    if (LOG_IGNORED) console.log("[IGNORED]", { reason: "duplicate", from: remoteJid, id: msgId });
    return;
  }

  const text = getTextFromBaileysMessage(msg.message);
  if (!text) return;

  if (LOG_INCOMING) {
    const preview = text.replace(/\s+/g, " ").slice(0, 160);
    console.log("[INCOMING]", { from: remoteJid, fromMe, id: msgId, preview });
  }

  lastMessageAt = new Date().toISOString();
  lastMessageFrom = remoteJid;

  if (!BACKEND_URL) {
    lastError = "BACKEND_URL is not configured";
    if (LOG_LIFECYCLE) console.error("[BOT] Missing BACKEND_URL env var.");
    await safeSendText(remoteJid, "Desculpe, o servidor esta sem configuracao (BACKEND_URL).");
    return;
  }

  try {
    const response = await axiosClient.post(`${BACKEND_URL}/ask`, {
      pergunta: text,
      session_id: `whatsapp_${remoteJid}`,
    });

    const reply = String(response?.data?.resposta || "").trim();
    if (!reply) {
      await safeSendText(remoteJid, "Desculpe, nao consegui gerar uma resposta agora.");
      return;
    }

    lastError = null;
    await safeSendText(remoteJid, reply);
  } catch (err) {
    lastError =
      err?.response?.data?.detail ||
      err?.response?.data ||
      err?.message ||
      String(err);
    console.error("[BOT] Error calling backend:", lastError);
    await safeSendText(remoteJid, "Desculpe, ocorreu um erro ao buscar a resposta.");
  }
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
    qrcodeTerminal.generate(qr, { small: true });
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
    qrCodeBase64 = "";
    connectedWid = sock?.user?.id || null;
    connectedNumber = normalizeConnectedNumber(connectedWid);
    lastError = null;
    if (LOG_LIFECYCLE && connectedNumber) console.log("[WA] Connected number:", connectedNumber);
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
      connectedNumber = null;
      connectedWid = null;
      try {
        fs.rmSync(path.resolve(AUTH_DIR), { recursive: true, force: true });
      } catch {}
      setTimeout(() => {
        void startWhatsApp();
      }, 1000);
      return;
    }

    // Retry connection after a short delay.
    setTimeout(() => {
      void startWhatsApp();
    }, 1500);
  }
}

async function startWhatsApp() {
  if (startInFlight) return startInFlight;

  startInFlight = (async () => {
    try {
      if (sock) {
        try {
          sock.end(new Error("Restarting"));
        } catch {}
      }

      lastState = "starting";
      lastStateAt = new Date().toISOString();
      connected = false;
      ready = false;

      const authPath = path.resolve(AUTH_DIR);
      const { state, saveCreds } = await useMultiFileAuthState(authPath);

      const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

      const logger = pino({
        level: process.env.BAILEYS_LOG_LEVEL || "silent",
      });

      sock = makeWASocket({
        version,
        auth: state,
        logger,
        printQRInTerminal: false,
        browser: ["Agente-Vagafogo", "Chrome", "1.0.0"],
        syncFullHistory: false,
        markOnlineOnConnect: true,
        generateHighQualityLinkPreview: true,
      });

      sock.ev.on("creds.update", saveCreds);
      sock.ev.on("connection.update", (u) => void onConnectionUpdate(u));

      sock.ev.on("messages.upsert", async (upsert) => {
        if (!upsert?.messages?.length) return;
        // "notify" indicates new incoming messages.
        if (upsert.type && upsert.type !== "notify") return;
        for (const msg of upsert.messages) {
          try {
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
      setTimeout(() => void startWhatsApp(), 2000);
    }
  })().finally(() => {
    startInFlight = null;
  });

  return startInFlight;
}

function resetMemoryState() {
  qrCodeBase64 = "";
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
  recentMessageIds.clear();
}

app.get("/", (req, res) => {
  res.json({ ok: true, service: "bot", connected, ready, lastState, lastStateAt });
});

app.get("/api/whatsapp/status", (req, res) => {
  res.json({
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
  });
});

app.get("/api/whatsapp/qrcode", async (req, res) => {
  if (ready) {
    res.status(400).json({ message: "Ja conectado." });
    return;
  }
  if (qrCodeBase64) {
    res.json({ qrCode: qrCodeBase64 });
    return;
  }

  // If nothing yet, ensure WA is starting and tell the UI to retry.
  void startWhatsApp();
  res.status(202).json({ message: "Gerando QR code, aguarde..." });
});

app.post("/api/whatsapp/logout", async (req, res) => {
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

app.post("/api/whatsapp/reset", async (req, res) => {
  try {
    if (sock) {
      try {
        sock.end(new Error("Reset"));
      } catch {}
    }
    resetMemoryState();
    try {
      fs.rmSync(path.resolve(AUTH_DIR), { recursive: true, force: true });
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

app.listen(PORT, () => {
  console.log(`[BOT] HTTP listening on :${PORT}`);
  void startWhatsApp();
});
