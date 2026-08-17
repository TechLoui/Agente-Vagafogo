# Atom Chatbot (WhatsApp Web + DeepSeek)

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
  - `POST /api/whatsapp/reset-sessions` (renegocia sessoes Signal **sem** deslogar)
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

## Persistencia com Firebase (Firestore)

Com Firebase configurado, **o prompt e a sessao do WhatsApp ficam salvos no Firestore**.
Resultado: ao subir uma atualizacao (redeploy), o cliente **NAO precisa reescanear o QR Code**
e o prompt continua o mesmo. Sem Firebase, o projeto continua funcionando usando disco local
(sessao volatil, perde no redeploy).

### 1) Criar o projeto e a chave
1. Crie um projeto no [Firebase Console](https://console.firebase.google.com/).
2. Ative o **Firestore Database** (modo producao).
3. Em **Configuracoes do projeto > Contas de servico**, clique em **Gerar nova chave privada**.
   Isso baixa um JSON (a "service account").

### 2) Configurar as variaveis de ambiente
As mesmas variaveis valem para o **bot** e para o **backend**:

```env
# Cole o conteudo do JSON da service account (em uma unica linha)
FIREBASE_SERVICE_ACCOUNT={"type":"service_account","project_id":"...", ...}
# (opcional) normalmente ja vem dentro do JSON
FIREBASE_PROJECT_ID=seu-projeto
```

Dica para Railway: como o JSON tem aspas/quebras de linha, o jeito mais seguro e
**codificar em base64** e colar o resultado em `FIREBASE_SERVICE_ACCOUNT`
(o codigo aceita JSON cru, base64 ou caminho de arquivo):

```bash
# Linux/Mac
base64 -w0 serviceAccount.json
```
```powershell
# Windows PowerShell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("serviceAccount.json"))
```

Variaveis especificas:
- Bot: `AUTH_COLLECTION` (colecao da sessao, default `atom_whatsapp_auth`)
- Backend: `FIREBASE_PROMPT_DOC` (doc do prompt, default `atom_chatbot/prompt`)

Para conferir se ligou: o backend em `GET /` retorna `"firebase_enabled": true`,
e o log do bot mostra `[WA] Auth state: Firestore collection ...`.

## Atendimento humano (caixa de entrada)

O atendimento e feito pela aba **Atendimentos** do painel (estilo Digisac):

- Toda conversa aparece em tempo real (cliente / bot / atendente).
- Botao **Assumir**: o bot para de responder **somente aquela** conversa.
- O atendente **responde pelo proprio site**.
- Botao **Devolver ao bot**: volta para o automatico.

O controle e **100% manual e explicito** (status `bot`/`human` por conversa no
Firestore). **Nao ha mais pausa automatica** por deteccao de mensagem nem
retomada por inatividade — essa logica automatica causava travamentos e foi
removida. Responder pelo WhatsApp do celular registra a mensagem na inbox, mas
**nao** pausa o bot (use o botao Assumir).

Para responder pelo site, o **backend** precisa saber a URL do bot:

```env
BOT_URL=https://SEU-BOT.up.railway.app   # no servico do backend
```

> Observacao: o "assumir" e detectado automaticamente pela resposta manual do
> atendente. Nao ha botao no painel — se quiser um controle manual (assumir/
> liberar por contato pela UI), da pra adicionar depois.

## Deploy (Railway + Hostinger)

### Bot (Railway)
- Desative "Serverless / Scale to zero" (o WhatsApp precisa ficar sempre ligado).
- Use apenas 1 replica.
- **Sem sobreposicao de deploy** (importante). Por padrao o Railway sobe o
  container novo ANTES de derrubar o velho. Os dois conectam com a MESMA sessao,
  um derruba o outro (`Reason: 440` / connection replaced) e, enquanto isso, os
  dois gravam estado de sessao na mesma colecao do Firestore — e assim que a
  sessao Signal corrompe (`Bad MAC` em loop, bot para de receber).
  O `bot/railway.json` ja fixa `overlapSeconds: 0` e `numReplicas: 1`. Se
  preferir pelo painel: servico do **bot** > **Settings** > **Deploy** >
  `Overlap` = **0**, `Replicas` = **1**, `Serverless`/"Scale to zero" =
  **desligado**.

### Deploy falhando com `##FORBIDDEN## repository forbidden`

Falha na etapa **Initialization > Snapshot code**, antes do build — o Railway
nao conseguiu baixar o repositorio. Nao e o codigo do projeto.

**Cheque PRIMEIRO se o GitHub esta com problema**, antes de mexer em qualquer
configuracao: https://www.githubstatus.com

```bash
curl -s https://www.githubstatus.com/api/v2/status.json
curl -s https://www.githubstatus.com/api/v2/components.json | grep -B2 degraded
```

Se **Webhooks** ou **API Requests** estiverem degradados, e do lado do GitHub:
o Railway falha o snapshot e para de receber os pushes (nem cria deployment
novo). Nao adianta reconectar nada — espere normalizar e clique **Redeploy**
no painel do Railway. Foi exatamente o que aconteceu em 17/08/2026.

So se o GitHub estiver 100% operacional e o erro persistir e que vale checar
acesso: GitHub > **Settings** > **Applications** > **Installed GitHub Apps** >
**Railway** > **Configure** (repositorio na lista de permitidos) e, no Railway,
servico > **Settings** > **Source**.
- Com **Firebase** configurado, a sessao fica no Firestore (recomendado) — nao precisa de volume.
  Sem Firebase, monte um volume persistente e aponte `AUTH_DIR` para ele.

Env sugerida:

```env
BACKEND_URL=https://SEU_BACKEND.up.railway.app
LOG_LIFECYCLE=1
LOG_INCOMING=1
FIREBASE_SERVICE_ACCOUNT=...   # JSON ou base64 da service account
```

### Backend (Railway)
Env:

```env
DEEPSEEK_API_KEY=...
FIREBASE_SERVICE_ACCOUNT=...   # mesma chave do bot (JSON ou base64)
```

### Frontend (Hostinger)
1) Configure `VITE_API_URL` e `VITE_BOT_API_URL` no build
2) `npm run build`
3) Suba `frontend/dist/` na Hostinger

## Bot conectado mas nao responde ("Bad MAC" nos logs)

Sintoma: o painel mostra **conectado**, o envio pelo site funciona, mas nenhuma
mensagem de cliente e processada. Nos logs, repetindo sem parar:

```
Session error:Error: Bad MAC Error: Bad MAC
Failed to decrypt message with any known session...
```

Causa: o registro da sessao **Signal** guardado saiu de sincronia com o ratchet
do remetente. O Baileys tenta decifrar sempre com o MESMO registro quebrado, e
nunca converge sozinho. Quando o contato afetado e o **proprio aparelho**
(`<numero-do-bot>.0`), a retentativa vira um loop que entope a fila de
recebimento e o bot fica mudo para todo mundo.

Correcao imediata (nao precisa reescanear o QR — `creds` e preservado):

```bash
# todas as sessoes
curl -X POST https://SEU-BOT.up.railway.app/api/whatsapp/reset-sessions

# ou apenas um contato
curl -X POST https://SEU-BOT.up.railway.app/api/whatsapp/reset-sessions \
  -H "Content-Type: application/json" \
  -d '{"jid":"5562XXXXXXXX@s.whatsapp.net"}'
```

As sessoes sao renegociadas sozinhas na proxima mensagem de cada contato.
Fora isso o bot ja se recupera automaticamente: apos
`DECRYPT_FAIL_THRESHOLD` (default 3) falhas seguidas de um mesmo contato, ele
invalida aquela sessao sozinho. Para acompanhar, `GET /api/whatsapp/status`
agora traz o campo `decryptFailures`.

## Login do painel

O login atual e um MVP (apenas no frontend):
- Email: `admin@vagafogo.com`
- Senha: `vagafogo123`

