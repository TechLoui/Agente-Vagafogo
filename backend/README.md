# Backend (FastAPI + DeepSeek)

Este servico fornece:
- `POST /ask` para gerar respostas via DeepSeek com contexto por `session_id`
- `GET/POST /api/prompt` para configurar o prompt usado pelo agente

## Variaveis de ambiente

Crie um `.env` (na pasta `backend/`) com:

```env
DEEPSEEK_API_KEY=coloque_sua_chave_aqui
```

Opcional:

```env
DEEPSEEK_MODEL=deepseek-chat
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_TIMEOUT_S=30
DEEPSEEK_MAX_TOKENS=500
DEEPSEEK_TEMPERATURE=0.7

PROMPT_PATH=data/prompt.txt
SESSION_TTL_SECONDS=7200
MAX_HISTORY_MESSAGES=20
```

## Rodar local

```bash
cd backend
python -m venv .venv
.venv\\Scripts\\activate
pip install -r requirements.txt
python main.py
```

Servidor:
- `http://localhost:8080`

