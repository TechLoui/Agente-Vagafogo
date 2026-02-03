# Agente Vagafogo (WhatsApp Web + DeepSeek)

Projeto enxuto para um agente de IA que:
- conecta no WhatsApp via QR Code (WhatsApp Web / multi-device)
- recebe mensagens
- chama a DeepSeek API com um prompt configuravel
- responde o cliente no proprio WhatsApp

Repositorio dividido em 3 apps:
- `bot/` (Node) - Conexao WhatsApp + API para QR/status + encaminhamento para o backend
- `backend/` (Python/FastAPI) - Prompt store + `/ask` (DeepSeek) + historico por `session_id`
- `frontend/` (React/Vite) - Painel (QR, prompt, chat de teste)

## Ficha tecnica (arquitetura)

**1) bot (WhatsApp Gateway)**
- Stack: Node.js + Express + Baileys
- Responsabilidade: manter sessao WhatsApp ativa 24/7; expor QR/status; enviar/receber mensagens
- Endpoints:
  - `GET /api/whatsapp/status`
  - `GET /api/whatsapp/qrcode`
  - `POST /api/whatsapp/logout`
  - `POST /api/whatsapp/reset`
- Env principal: `BACKEND_URL`

**2) backend (AI + Prompt)**
- Stack: FastAPI + Requests
- Responsabilidade: armazenar prompt e conversar com DeepSeek com historico por sessao
- Endpoints:
  - `POST /ask`
  - `GET /api/prompt`
  - `POST /api/prompt`
- Env principal: `DEEPSEEK_API_KEY`

**3) frontend (Painel)**
- Stack: React + Vite + Tailwind
- Responsabilidade: UI para conectar WhatsApp (QR), editar prompt e testar o agente
- Env principal (build-time):
  - `VITE_BOT_API_URL`
  - `VITE_API_URL`

## Rodar local (dev)

### 1) Backend

```bash
cd backend
python -m venv .venv
.venv\\Scripts\\activate
pip install -r requirements.txt
python main.py
```

### 2) Bot

```bash
cd bot
npm install
copy .env.example .env
npm start
```

### 3) Frontend

```bash
cd frontend
npm install
copy .env.example .env
npm run dev
```

## Deploy (Railway + Hostinger)

### Bot (Railway)
- Desative "Serverless / Scale to zero" (o WhatsApp precisa ficar sempre ligado).
- Use apenas 1 replica.
- Monte um volume/armazenamento persistente e aponte `AUTH_DIR` para ele (senao a sessao cai em restart/deploy).

Env sugerida:

```env
BACKEND_URL=https://SEU_BACKEND.up.railway.app
LOG_LIFECYCLE=1
LOG_INCOMING=1
```

### Backend (Railway)
Env:

```env
DEEPSEEK_API_KEY=...
```

### Frontend (Hostinger)
1) Configure `VITE_API_URL` e `VITE_BOT_API_URL` no build
2) `npm run build`
3) Suba `frontend/dist/` na Hostinger

## Login do painel

O login atual e um MVP (apenas no frontend):
- Email: `admin@vagafogo.com`
- Senha: `vagafogo123`

