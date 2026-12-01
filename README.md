# Agente Vagafogo (WhatsApp Web + DeepSeek)

## Arquitetura integrada, servicos separados

O painel oficial agora e a rota `/agente` do projeto principal Vagafogo. A pasta
`frontend/` deste subprojeto e legada e nao deve ser publicada. Permanecem dois
servicos Railway privados:

- `bot/`: gateway Baileys, sempre com **uma replica**, responsavel pelo QR e pela
  sessao do WhatsApp;
- `backend/`: IA/DeepSeek e prompt enquanto a orquestracao ainda nao foi portada
  para o backend Node principal.

O backend principal acessa ambos com `AGENT_GATEWAY_URL`, `AGENT_AI_URL` e
`AGENT_INTERNAL_API_TOKEN`. Nos dois servicos do agente, configure o mesmo segredo
em `INTERNAL_API_TOKEN` e use `REQUIRE_AUTH=1`.

O Firebase original do agente deve ser mantido nos dois servicos. Ele continua
guardando a sessao tecnica ja vinculada ao WhatsApp, o prompt e os controles por
contato. Nao troque essas credenciais pelas do `banco-vagafogo`: reservas, leads,
pagamentos, jornadas e campanhas pertencem ao backend principal e sao acessados
somente pelas APIs internas autenticadas.

Mensagens nao sao persistidas e ficam apenas na memoria do gateway durante a
sessao ativa, expirando pelo `ACTIVE_SESSION_TTL_SECONDS`. Audios nao sao
baixados, armazenados nem transcritos: o cliente e orientado a escrever ou usar
o site oficial. O Firestore guarda somente a sessao tecnica do
WhatsApp, o prompt e o modo por contato (`human` ou `blocked`).

O agente:
- conecta no WhatsApp via QR Code (WhatsApp Web / multi-device)
- recebe mensagens
- chama a DeepSeek API com um prompt configuravel e ferramentas do Vagafogo
- consulta experiencias individuais, combos, disponibilidade, capacidade e preco no sistema oficial
- mantem um checklist temporario para dados recebidos em qualquer ordem
- exige idades das categorias configuradas e confirmacao da regra bariatrica
- cria pre-reserva + PIX depois da confirmacao explicita do cliente
- envia o QR Code sem legenda e depois somente o copia e cola do PIX
- remove qualquer URL do Asaas antes da resposta
- para cartao, envia apenas um link oficial `vagafogo.com.br` ja com a oferta selecionada
- registra somente o lead estruturado no banco principal
- envia campanhas de texto ou foto + legenda solicitadas pelo CRM
- responde o cliente no proprio WhatsApp

Repositorio dividido em 3 apps:
- `bot/` (Node) - Conexao WhatsApp + API para QR/status + encaminhamento para o backend
- `backend/` (Python/FastAPI) - Prompt store + `/ask` (DeepSeek) + contexto temporario por `session_id`
- `frontend/` (React/Vite) - Painel legado; nao publicar apos a unificacao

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
  - `POST /api/whatsapp/campaign-send` (uso interno do Vagafogo)
- Env principal: `BACKEND_URL`, `MAIN_BACKEND_URL`, `INTERNAL_API_TOKEN`

**2) backend (AI + Prompt)**
- Stack: FastAPI + Requests
- Responsabilidade: armazenar prompt, manter contexto apenas em memoria e orquestrar as ferramentas do Vagafogo
- Endpoints:
  - `POST /ask`
  - `GET /api/prompt`
  - `POST /api/prompt`
- Env principal: `DEEPSEEK_API_KEY`, `VAGAFOGO_API_URL`, `INTERNAL_API_TOKEN`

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

O frontend desta pasta e legado. O painel ativo fica em `/agente` no repositorio
`TechLoui/Vagafogo` e usa o mesmo login Firebase do `/CRM`.

### Conexao, QR e diagnostico

O polling do QR acompanha uma unica tentativa de conexao e respeita o backoff;
nao substitui o socket a cada consulta. O endpoint retorna `202` enquanto aguarda,
`200` com `qrCode` quando disponivel ou `200` com `ready: true` se ja conectou.
QRs de sockets encerrados ou substituidos sao descartados.

A versao do protocolo e consultada com timeout e cache. O pareamento novo usa
a versao publicada pelo WhatsApp Web; uma recusa `405` permite uma atualizacao
controlada e impede reutilizar a mesma versao recusada. O erro `405` nao apaga a
sessao salva. O reset continua sendo uma acao explicita do administrador.

O `GET /` informa build, estado, versao selecionada e detalhes permitidos da
ultima desconexao. O status autenticado inclui as tentativas e a proxima
reconexao. Esses diagnosticos nao incluem QR, credenciais ou conteudo de mensagens.
Para verificar o ciclo sem acessar WhatsApp, Firestore ou credenciais reais:

```bash
node --test bot/test/*.test.js
```

## Persistencia com Firebase (Firestore)

Com o Firebase original do agente configurado, **o prompt e a sessao do WhatsApp ficam salvos no Firestore**.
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

## Atendimento humano e bloqueio por contato

O atendimento e feito pela aba **Atendimentos** em `/agente`:

- A conversa ativa aparece em tempo real apenas na memoria do gateway.
- Botao **Assumir**: o bot para de responder **somente aquela** conversa.
- O atendente **responde pelo proprio site**.
- Botao **Devolver ao bot**: volta para o automatico.
- Botao **Bloquear**: impede respostas automaticas, manuais, testes e campanhas
  para aquele contato ate o desbloqueio.
- Encerrar sessao descarta imediatamente o conteudo em memoria.

O controle e **100% manual e explicito** (modo `bot`, `human` ou `blocked` por
contato no Firestore original do agente). Nao existe historico permanente de
mensagens, audios ou transcricoes; os antigos endpoints de historico retornam
HTTP 410.

Para responder pelo site, o **backend** precisa saber a URL do bot:

```env
BOT_URL=https://SEU-BOT.up.railway.app   # no servico do backend
```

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
MAIN_BACKEND_URL=https://vagafogo-production.up.railway.app
INTERNAL_API_TOKEN=mesmo-segredo-dos-tres-servicos
REQUIRE_AUTH=1
LOG_LIFECYCLE=1
LOG_INCOMING=1
FIREBASE_SERVICE_ACCOUNT=...   # JSON ou base64 da service account
```

### Backend (Railway)
Env:

```env
DEEPSEEK_API_KEY=...
FIREBASE_SERVICE_ACCOUNT=...   # mesma chave do bot (JSON ou base64)
VAGAFOGO_API_URL=https://vagafogo-production.up.railway.app
INTERNAL_API_TOKEN=mesmo-segredo-dos-tres-servicos
REQUIRE_AUTH=1
```

### Backend principal Vagafogo (Railway)

No servico ligado ao repositorio `TechLoui/Vagafogo`:

```env
AGENT_GATEWAY_URL=https://SEU-BOT.up.railway.app
AGENT_AI_URL=https://SEU_BACKEND-IA.up.railway.app
AGENT_INTERNAL_API_TOKEN=mesmo-segredo-dos-tres-servicos
PUBLIC_SITE_BASE_URL=https://vagafogo.com.br
PUBLIC_API_BASE_URL=https://vagafogo-production.up.railway.app
```

A flag `WHATSAPP_CAMPAIGNS_ENABLED` deve continuar desligada ate o teste em
`/agente` validar os cinco itens do diagnostico, a simulacao de reserva, uma
mensagem isolada e uma foto com legenda.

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

O painel oficial `/agente` usa exatamente o mesmo Firebase Auth e a mesma
politica de administradores do `/CRM`. Nao existe senha fixa no codigo deste
repositorio.

