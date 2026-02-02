const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

let client;
let qrCodeBase64 = "";
let connected = false;
let ready = false;
let lastMessageAt = null;
let lastMessageFrom = null;
let lastError = null;
let lastState = null;
let lastStateAt = null;
let initializing = false;
let connectedNumber = null;
let connectedWid = null;
let lastEventAt = null;
let lastEventFrom = null;
let lastEventType = null;
let lastEventFromMe = null;

const backendTimeoutMs = Number(process.env.BACKEND_TIMEOUT_MS || "15000");
const axiosClient = axios.create({ timeout: backendTimeoutMs });
const logIncoming = process.env.LOG_INCOMING !== "0";
const logLifecycle = process.env.LOG_LIFECYCLE !== "0";
const allowFromMe = process.env.ALLOW_FROM_ME === "1";
const statePollMs = Number(process.env.STATE_POLL_MS || "15000");
const authDir = process.env.AUTH_DIR || ".wwebjs_auth";
const cacheDir = process.env.CACHE_DIR || ".wwebjs_cache";

const recentMessageIds = new Set();

function rememberMessageId(msg) {
  const id = msg?.id?._serialized || msg?.id?.id || null;
  if (!id) return false;
  if (recentMessageIds.has(id)) return true;
  recentMessageIds.add(id);
  if (recentMessageIds.size > 200) {
    const first = recentMessageIds.values().next().value;
    recentMessageIds.delete(first);
  }
  return false;
}

async function safeReply(msg, text) {
  if (!text) return;
  try {
    return await msg.reply(text, undefined, { sendSeen: false });
  } catch (err) {
    try {
      return await client.sendMessage(msg.from, text, { sendSeen: false });
    } catch (sendErr) {
      console.error('Falha ao enviar resposta:', sendErr?.message || sendErr);
    }
  }
}

// ========== Inicializacao do WhatsApp ==========

client = new Client({
  authStrategy: new LocalAuth(),
  puppeteer: {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-zygote'
    ]
  }
});

client.on('qr', (qr) => {
  require('qrcode').toDataURL(qr, (err, url) => {
    qrCodeBase64 = url;
    connected = false;
    ready = false;
    if (logLifecycle) console.log('Novo QR code disponivel! Escaneie no WhatsApp.');
  });
  qrcode.generate(qr, { small: true });
});

client.on('ready', () => {
  connected = true;
  ready = true;
  qrCodeBase64 = "";
  connectedNumber = client.info?.wid?.user || null;
  connectedWid = client.info?.wid?._serialized || null;
  if (logLifecycle) console.log('WhatsApp conectado (ready).');
  if (logLifecycle && connectedNumber) console.log('Conta conectada:', connectedNumber);
});

client.on('authenticated', () => {
  connected = true;
  qrCodeBase64 = "";
  connectedNumber = client.info?.wid?.user || connectedNumber;
  connectedWid = client.info?.wid?._serialized || connectedWid;
  if (logLifecycle) console.log('Autenticado.');
});

client.on('auth_failure', (message) => {
  connected = false;
  ready = false;
  qrCodeBase64 = "";
  lastError = message || 'auth_failure';
  console.error('Falha de autenticacao:', message);
});

client.on('disconnected', (reason) => {
  connected = false;
  ready = false;
  qrCodeBase64 = "";
  console.log('Desconectado:', reason);
  setTimeout(() => {
    try {
      if (!initializing) client.initialize();
    } catch (e) {
      console.error('Erro ao reinicializar apos desconexao:', e?.message || e);
    }
  }, 2000);
});

client.on('loading_screen', (percent, message) => {
  if (logLifecycle) console.log('Loading screen:', percent, message);
});

client.on('change_state', (state) => {
  if (logLifecycle) console.log('Change state:', state);
});

// ========== Estado ==========

async function refreshState() {
  try {
    const state = await client.getState();
    lastState = state;
    lastStateAt = new Date().toISOString();
    if (state === 'CONNECTED') {
      ready = true;
    } else if (state) {
      ready = false;
    }
    if (logLifecycle) console.log('State:', state);
    if (!connectedNumber && client.info?.wid?.user) {
      connectedNumber = client.info?.wid?.user || null;
      connectedWid = client.info?.wid?._serialized || null;
      if (logLifecycle) console.log('Conta conectada:', connectedNumber);
    }
  } catch (err) {
    lastState = 'ERROR';
    lastStateAt = new Date().toISOString();
    ready = false;
    if (logLifecycle) console.log('State error:', err?.message || err);
  }
}

// ========== Recebendo mensagens ==========

async function handleIncomingMessage(msg, source) {
  lastEventAt = new Date().toISOString();
  lastEventFrom = msg?.from || null;
  lastEventType = msg?.type || null;
  lastEventFromMe = !!msg?.fromMe;

  if (rememberMessageId(msg)) {
    if (logIncoming) console.log('[IGNORED] Duplicate message id.');
    return;
  }

  if (logIncoming) {
    const bodyPreview = (msg.body || msg.caption || "").replace(/\s+/g, " ").slice(0, 160);
    console.log('[INCOMING]', {
      source,
      from: msg.from,
      fromMe: msg.fromMe,
      type: msg.type,
      hasMedia: msg.hasMedia,
      timestamp: msg.timestamp,
      bodyPreview
    });
  }

  if (msg.fromMe && !allowFromMe) {
    if (logIncoming) console.log('[IGNORED] fromMe=true (mensagem do proprio numero).');
    return;
  }

  const text = (msg.body || msg.caption || "").trim();
  if (!text) {
    if (logIncoming) console.log('[IGNORED] Mensagem sem texto (ex: midia/arquivo).');
    return;
  }

  try {
    lastMessageAt = new Date().toISOString();
    lastMessageFrom = msg.from || null;
    const backendUrl = process.env.BACKEND_URL || 'https://backend-production-51a3.up.railway.app';
    const response = await axiosClient.post(`${backendUrl}/ask`, {
      pergunta: text,
      session_id: `whatsapp_${msg.from}`
    });

    const resposta = response?.data?.resposta;
    if (resposta) {
      lastError = null;
      await safeReply(msg, resposta);
    } else {
      await safeReply(msg, 'Desculpe, nao consegui encontrar uma resposta.');
    }
  } catch (err) {
    lastError = err?.response?.data || err?.message || String(err);
    console.error('Erro ao buscar resposta:', lastError);
    await safeReply(msg, 'Desculpe, ocorreu um erro ao buscar a resposta.');
  }
}

client.on('message', async (msg) => {
  await handleIncomingMessage(msg, 'message');
});

client.on('message_create', async (msg) => {
  if (!msg.fromMe) {
    await handleIncomingMessage(msg, 'message_create');
  }
});

// ========== API REST para o frontend React ==========

app.get('/api/whatsapp/status', (req, res) => {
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
    lastEventFromMe
  });
});

app.get('/api/whatsapp/state', async (req, res) => {
  await refreshState();
  res.json({ connected, ready, lastState, lastStateAt, lastError });
});

app.get('/api/whatsapp/qrcode', (req, res) => {
  if (connected) {
    res.status(400).json({ message: 'Ja conectado.' });
  } else if (qrCodeBase64) {
    res.json({ qrCode: qrCodeBase64 });
  } else {
    if (client.info) {
      res.status(202).json({ message: 'QR code sendo gerado, aguarde...' });
    } else {
      if (!initializing) client.initialize();
      res.status(202).json({ message: 'Inicializando WhatsApp, aguarde...' });
    }
  }
});

app.post('/api/whatsapp/logout', async (req, res) => {
  try {
    if (!client) {
      return res.status(500).json({ error: 'Cliente nao inicializado' });
    }
    await client.logout();
    connected = false;
    ready = false;
    qrCodeBase64 = "";
    console.log('Logout realizado. Novo QR sera gerado...');
    setTimeout(() => client.initialize(), 1000);
    res.json({ ok: true });
  } catch (e) {
    console.error('Erro no logout:', e?.message || e);
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post('/api/whatsapp/reset', async (req, res) => {
  try {
    initializing = true;
    try {
      await client.destroy();
    } catch {}
    try {
      fs.rmSync(path.resolve(authDir), { recursive: true, force: true });
      fs.rmSync(path.resolve(cacheDir), { recursive: true, force: true });
    } catch {}
    connected = false;
    ready = false;
    qrCodeBase64 = "";
    lastState = null;
    lastStateAt = null;
    lastError = null;
    setTimeout(() => {
      initializing = false;
      client.initialize();
    }, 500);
    res.json({ ok: true, message: 'Sessao resetada. Novo QR sera gerado.' });
  } catch (e) {
    initializing = false;
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

const PORT = process.env.PORT || 8001;
app.listen(PORT, () => {
  console.log('API WhatsApp ouvindo na porta ' + PORT);
  initializing = true;
  client.initialize();
  setTimeout(() => { initializing = false; }, 3000);
  setInterval(() => { refreshState(); }, statePollMs);
});
