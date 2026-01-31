const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const fs = require('fs');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

let client;
let qrCodeBase64 = "";
let connected = false;
const backendTimeoutMs = Number(process.env.BACKEND_TIMEOUT_MS || "15000");
const axiosClient = axios.create({ timeout: backendTimeoutMs });
const logIncoming = process.env.LOG_INCOMING !== "0";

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

// ========== Inicialização do WhatsApp ==========

client = new Client({
  authStrategy: new LocalAuth(),
  puppeteer: {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  }
});

client.on('qr', (qr) => {
  require('qrcode').toDataURL(qr, (err, url) => {
    qrCodeBase64 = url;
    connected = false;
    console.log('Novo QR code disponível! Escaneie no WhatsApp.');
  });
  // Exibe o QR no terminal para debugging
  qrcode.generate(qr, { small: true });
});

client.on('ready', () => {
  connected = true;
  qrCodeBase64 = "";
  console.log('WhatsApp conectado!');
});

client.on('authenticated', () => {
  connected = true;
  qrCodeBase64 = "";
  console.log('Autenticado!');
});

client.on('auth_failure', (message) => {
  connected = false;
  qrCodeBase64 = "";
  console.error('Falha de autenticação:', message);
});

client.on('disconnected', (reason) => {
  connected = false;
  qrCodeBase64 = "";
  console.log('Desconectado:', reason);
  // Tenta reconectar automaticamente após um curto atraso
  setTimeout(() => {
    try {
      client.initialize();
    } catch (e) {
      console.error('Erro ao reinicializar após desconexão:', e?.message || e);
    }
  }, 2000);
});

// Bot agora usa o mesmo sistema do backend principal

// ========== Recebendo mensagens ==========

client.on('message', async msg => {
  if (logIncoming) {
    const bodyPreview = (msg.body || "").replace(/\s+/g, " ").slice(0, 160);
    console.log("[INCOMING]", {
      from: msg.from,
      fromMe: msg.fromMe,
      type: msg.type,
      hasMedia: msg.hasMedia,
      timestamp: msg.timestamp,
      bodyPreview
    });
  }

  if (msg.fromMe) {
    if (logIncoming) console.log("[IGNORED] Mensagem enviada pelo pr�prio n�mero (fromMe=true).");
    return;
  }

  if (!msg.body) {
    if (logIncoming) console.log("[IGNORED] Mensagem sem body (ex: m�dia/�udio/sticker).");
    return;
  }

  if (msg.body) {
    try {
      const backendUrl = process.env.BACKEND_URL || 'https://back-production-2d8f.up.railway.app';
      // Usar o mesmo endpoint do backend com sessão
      const response = await axiosClient.post(`${backendUrl}/ask`, { 
        pergunta: msg.body,
        session_id: `whatsapp_${msg.from}` // Sessão por número do WhatsApp
      });
      
      // Log da resposta removido para reduzir custo de logs
      
      const resposta = response.data.resposta;
      if (resposta) {
        await safeReply(msg, resposta);
      } else {
        await safeReply(msg, "Desculpe, não consegui encontrar uma resposta.");
      }
    } catch (err) {
      console.error("Erro ao buscar resposta:", err?.response?.data || err.message);
      await safeReply(msg, "Desculpe, ocorreu um erro ao buscar a resposta.");
    }
  }
});

// ========== API REST para o frontend React ==========

// Status de conexão
app.get('/api/whatsapp/status', (req, res) => {
  res.json({ connected });
});

// QR Code (caso não conectado)
app.get('/api/whatsapp/qrcode', (req, res) => {
  if (connected) {
    res.status(400).json({ message: "Já conectado." });
  } else if (qrCodeBase64) {
    res.json({ qrCode: qrCodeBase64 });
  } else {
    // Se não tem QR code, forçar geração
    if (client.info) {
      // Cliente já inicializado, apenas aguardar
      res.status(202).json({ message: "QR code sendo gerado, aguarde..." });
    } else {
      // Inicializar cliente se necessário
      client.initialize();
      res.status(202).json({ message: "Inicializando WhatsApp, aguarde..." });
    }
  }
});

// Logout/desconectar
app.post('/api/whatsapp/logout', async (req, res) => {
  try {
    if (!client) {
      return res.status(500).json({ error: 'Cliente não inicializado' });
    }
    // Faz logout corretamente da sessão (LocalAuth inválido)
    await client.logout();
    connected = false;
    qrCodeBase64 = "";
    console.log('Logout realizado. Novo QR será gerado...');
    setTimeout(() => client.initialize(), 1000);
    res.json({ ok: true });
  } catch (e) {
    console.error('Erro no logout:', e?.message || e);
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// Bot usa apenas endpoints do backend principal - sem endpoints próprios

const PORT = process.env.PORT || 8001;
app.listen(PORT, () => {
  console.log('API WhatsApp ouvindo na porta ' + PORT);
  client.initialize();
});

