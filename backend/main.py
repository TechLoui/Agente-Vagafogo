import base64
import os
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Dict, List, Optional
from zoneinfo import ZoneInfo

import requests
import uvicorn
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

import firebase_store
import conversations
import quick_replies
import bot_config

load_dotenv()

BASE_DIR = os.path.dirname(__file__)


def _resolve_path(p: str) -> str:
    if os.path.isabs(p):
        return p
    return os.path.join(BASE_DIR, p)


PROMPT_PATH = _resolve_path(os.getenv("PROMPT_PATH", "data/prompt.txt"))
DEFAULT_PROMPT = (
    "Voce e um assistente virtual prestativo. "
    "Responda sempre em PT-BR, com mensagens curtas e objetivas."
)

DEEPSEEK_API_KEY = os.getenv("DEEPSEEK_API_KEY", "").strip()
DEEPSEEK_BASE_URL = os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com").rstrip("/")
DEEPSEEK_MODEL = os.getenv("DEEPSEEK_MODEL", "deepseek-v4-flash")
DEEPSEEK_TIMEOUT_S = float(os.getenv("DEEPSEEK_TIMEOUT_S", "30"))
DEEPSEEK_MAX_TOKENS = int(os.getenv("DEEPSEEK_MAX_TOKENS", "8000"))
DEEPSEEK_TEMPERATURE = float(os.getenv("DEEPSEEK_TEMPERATURE", "0.7"))

SESSION_TTL_SECONDS = int(os.getenv("SESSION_TTL_SECONDS", "7200"))  # 2h
MAX_HISTORY_MESSAGES = int(os.getenv("MAX_HISTORY_MESSAGES", "20"))  # user+assistant

# URL do servico do bot (para enviar mensagens pelo painel).
BOT_URL = os.getenv("BOT_URL", "").rstrip("/")

# ----- Autenticacao -----
# Interruptor: quando "1", as rotas do painel exigem token do Firebase.
# Padrao desligado para nao quebrar nada ate tudo estar configurado.
REQUIRE_AUTH = (os.getenv("REQUIRE_AUTH", "") or "").strip().lower() in ("1", "true", "yes", "on")
# Segredo compartilhado backend<->bot (para chamadas internas, ex.: /ask).
INTERNAL_API_TOKEN = (os.getenv("INTERNAL_API_TOKEN", "") or "").strip()


def _verify_firebase(authorization: Optional[str]) -> Optional[dict]:
    if not authorization or not authorization.lower().startswith("bearer "):
        return None
    token = authorization.split(" ", 1)[1].strip()
    try:
        firebase_store.init()  # garante app inicializado
        from firebase_admin import auth as fb_auth
        return fb_auth.verify_id_token(token)
    except Exception:
        return None


def require_user(authorization: Optional[str] = Header(None)):
    """Exige um ID token valido do Firebase (rotas do painel)."""
    if not REQUIRE_AUTH:
        return None
    user = _verify_firebase(authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Nao autenticado")
    return user


def require_user_or_service(
    authorization: Optional[str] = Header(None),
    x_internal_token: Optional[str] = Header(None),
):
    """Aceita token do Firebase (painel) OU o segredo interno (bot)."""
    if not REQUIRE_AUTH:
        return None
    if INTERNAL_API_TOKEN and x_internal_token and x_internal_token == INTERNAL_API_TOKEN:
        return {"service": True}
    user = _verify_firebase(authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Nao autenticado")
    return user


def load_prompt_from_disk() -> str:
    try:
        with open(PROMPT_PATH, "r", encoding="utf-8") as f:
            content = f.read().strip()
            return content if content else DEFAULT_PROMPT
    except FileNotFoundError:
        return DEFAULT_PROMPT
    except Exception:
        return DEFAULT_PROMPT


def save_prompt_to_disk(prompt: str) -> None:
    os.makedirs(os.path.dirname(PROMPT_PATH), exist_ok=True)
    with open(PROMPT_PATH, "w", encoding="utf-8", newline="\n") as f:
        f.write(prompt.strip() + "\n")


def load_prompt() -> str:
    """Prefere o Firestore (sobrevive a redeploy); cai no disco como ultimo recurso.

    IMPORTANTE: NUNCA grava o disco de volta no Firestore. Se a leitura do
    Firestore falhar (ex.: 429) ou vier vazia, usamos o disco apenas em memoria,
    sem sobrescrever o prompt salvo no banco. So o salvamento explicito no painel
    (persist_prompt) grava no Firestore.
    """
    remote = firebase_store.get_prompt()
    if remote is not None:
        return remote
    return load_prompt_from_disk()


def persist_prompt(prompt: str) -> None:
    """Write the prompt to both Firestore (durable) and disk (local cache)."""
    save_prompt_to_disk(prompt)
    firebase_store.set_prompt(prompt)


prompt_in_memory = load_prompt()


@dataclass
class SessionState:
    messages: List[Dict[str, str]] = field(default_factory=list)
    last_access: float = field(default_factory=lambda: time.time())


sessions: Dict[str, SessionState] = {}
_cleanup_counter = 0


def cleanup_sessions_if_needed() -> None:
    global _cleanup_counter
    _cleanup_counter += 1
    if _cleanup_counter % 50 != 0:
        return
    now = time.time()
    expired = [sid for sid, s in sessions.items() if (now - s.last_access) > SESSION_TTL_SECONDS]
    for sid in expired:
        sessions.pop(sid, None)


def deepseek_chat(system_prompt: str, history_messages: List[Dict[str, str]]) -> str:
    if not DEEPSEEK_API_KEY:
        raise HTTPException(status_code=500, detail="DEEPSEEK_API_KEY not configured")

    headers = {
        "Authorization": f"Bearer {DEEPSEEK_API_KEY}",
        "Content-Type": "application/json",
    }
    url = f"{DEEPSEEK_BASE_URL}/chat/completions"
    messages = [{"role": "system", "content": system_prompt}] + history_messages

    # Ate 3 tentativas no total, cobrindo tres casos transitorios:
    # - conexao reaproveitada (keep-alive) que o servidor remoto ja fechou
    #   (ConnectionError / RemoteDisconnected);
    # - resposta HTTP 200 mas com conteudo vazio;
    # - resposta CORTADA por estourar o limite de tokens (finish_reason ==
    #   "length" -- o sinal oficial da API, mais confiavel que so olhar o
    #   texto). Nesse caso tenta de novo com o DOBRO de tokens, em vez de
    #   mandar frase pela metade pro cliente (ex.: link cortado no meio).
    #   Ja aconteceu de vir cortada mesmo em max_tokens=2000 -- por isso o
    #   default ja comeca alto (8000): a IA e cobrada pelo que GERA de fato,
    #   nao pelo teto, entao nao ha custo em dar folga desde a 1a tentativa.
    #   O retry (ate 16000) fica so como rede de seguranca para o caso raro
    #   de precisar de ainda mais.
    # Erros deterministicos (HTTP 4xx, formato invalido) NAO sao retentados --
    # tentar de novo so repetiria o mesmo erro.
    max_tokens = DEEPSEEK_MAX_TOKENS
    content = ""
    last_error: Optional[str] = None
    attempts = 3
    for attempt in range(attempts):
        payload = {
            "model": DEEPSEEK_MODEL,
            "messages": messages,
            "max_tokens": max_tokens,
            "temperature": DEEPSEEK_TEMPERATURE,
        }
        try:
            r = requests.post(url, headers=headers, json=payload, timeout=DEEPSEEK_TIMEOUT_S)
        except requests.exceptions.ConnectionError as e:
            last_error = str(e)
            if attempt < attempts - 1:
                continue
            raise HTTPException(status_code=502, detail=f"DeepSeek request failed: {last_error}") from e
        except requests.RequestException as e:
            raise HTTPException(status_code=502, detail=f"DeepSeek request failed: {e}") from e

        if r.status_code != 200:
            raise HTTPException(status_code=502, detail=f"DeepSeek HTTP {r.status_code}: {r.text[:400]}")

        data: Dict[str, Any] = r.json()
        try:
            choice = data["choices"][0]
            content = str(choice["message"]["content"]).strip()
            finish_reason = choice.get("finish_reason")
        except Exception:
            raise HTTPException(status_code=502, detail="Invalid DeepSeek response format")

        if content and finish_reason != "length":
            return content

        if finish_reason == "length":
            last_error = f"resposta cortada por limite de tokens (max_tokens={max_tokens})"
            max_tokens = min(max_tokens * 2, 16000)
            print(f"[deepseek] {last_error}, tentando de novo com max_tokens={max_tokens}")
        else:
            last_error = "DeepSeek retornou conteudo vazio"

    # Ultima tentativa tambem veio cortada/vazia: prefere devolver o texto
    # (mesmo truncado) a um erro, se houver algum conteudo.
    if content:
        return content
    raise HTTPException(status_code=502, detail=f"DeepSeek request failed: {last_error}")


def build_system_prompt(user_prompt: str) -> str:
    # Provide time context without overriding the user-defined prompt.
    now_sp = datetime.now(ZoneInfo("America/Sao_Paulo"))
    return (
        f"{user_prompt.strip()}\n\n"
        f"[Contexto]\n"
        f"- Data/hora atual (America/Sao_Paulo): {now_sp.isoformat(timespec='seconds')}\n"
        f"- Canal: WhatsApp\n"
    )


class AskRequest(BaseModel):
    pergunta: str = Field(..., min_length=1)
    session_id: Optional[str] = None


class AskResponse(BaseModel):
    resposta: str
    session_id: str


class PromptRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=50_000)


app = FastAPI(title="Agente Vagafogo Backend", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
def health() -> Dict[str, Any]:
    return {
        "ok": True,
        "service": "backend",
        "has_deepseek_key": bool(DEEPSEEK_API_KEY),
        "firebase_enabled": firebase_store.enabled(),
    }


def deepseek_balance() -> Dict[str, Any]:
    """Consulta o saldo da conta dona da chave configurada (mascara a chave)."""
    if not DEEPSEEK_API_KEY:
        return {"key_present": False}
    info: Dict[str, Any] = {"key_present": True, "key_tail": DEEPSEEK_API_KEY[-4:]}
    try:
        r = requests.get(
            f"{DEEPSEEK_BASE_URL}/user/balance",
            headers={"Authorization": f"Bearer {DEEPSEEK_API_KEY}"},
            timeout=15,
        )
        info["http_status"] = r.status_code
        try:
            info["balance"] = r.json()
        except Exception:
            info["raw"] = r.text[:300]
    except Exception as e:
        info["error"] = str(e)[:200]
    return info


@app.get("/api/diag", dependencies=[Depends(require_user)])
def diag() -> Dict[str, Any]:
    return {
        "firebase": firebase_store.diagnostics(),
        "deepseek": deepseek_balance(),
        "config": {
            "model": DEEPSEEK_MODEL,
            "max_tokens": DEEPSEEK_MAX_TOKENS,
            "temperature": DEEPSEEK_TEMPERATURE,
            "timeout_s": DEEPSEEK_TIMEOUT_S,
        },
    }


@app.get("/api/prompt", dependencies=[Depends(require_user)])
def get_prompt() -> Dict[str, str]:
    global prompt_in_memory
    return {"prompt": prompt_in_memory}


@app.post("/api/prompt", dependencies=[Depends(require_user)])
def set_prompt(req: PromptRequest) -> Dict[str, Any]:
    global prompt_in_memory
    prompt_in_memory = req.prompt.strip()
    persist_prompt(prompt_in_memory)
    sessions.clear()
    return {"ok": True, "saved_length": len(prompt_in_memory)}


# ----- Caixa de entrada (atendimentos) -----

class StatusRequest(BaseModel):
    status: str = Field(..., pattern="^(bot|human)$")


class EnviarRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=4096)


@app.get("/api/conversas", dependencies=[Depends(require_user)])
def api_conversas() -> Dict[str, Any]:
    return {"conversas": conversations.list_conversations()}


@app.get("/api/conversas/{jid}/mensagens", dependencies=[Depends(require_user)])
def api_mensagens(jid: str, after: int = 0) -> Dict[str, Any]:
    return {"mensagens": conversations.get_messages(jid, after=after)}


@app.post("/api/conversas/{jid}/status", dependencies=[Depends(require_user)])
def api_set_status(jid: str, req: StatusRequest) -> Dict[str, Any]:
    return {"ok": conversations.set_status(jid, req.status)}


@app.post("/api/conversas/{jid}/lida", dependencies=[Depends(require_user)])
def api_lida(jid: str) -> Dict[str, Any]:
    return {"ok": conversations.mark_read(jid)}


@app.get("/api/conversas/{jid}/audio/{audio_id}", dependencies=[Depends(require_user)])
def api_audio(jid: str, audio_id: str) -> Response:
    data = conversations.get_audio(jid, audio_id)
    if not data:
        raise HTTPException(status_code=404, detail="audio nao encontrado")
    try:
        raw = base64.b64decode(data)
    except Exception:
        raise HTTPException(status_code=500, detail="audio invalido")
    return Response(content=raw, media_type="audio/ogg")


class ConfigRequest(BaseModel):
    typingEnabled: Optional[bool] = None
    replyDelayMs: Optional[int] = Field(None, ge=0, le=60000)
    typingMsPerChar: Optional[int] = Field(None, ge=0, le=2000)
    typingMinMs: Optional[int] = Field(None, ge=0, le=60000)
    typingMaxMs: Optional[int] = Field(None, ge=0, le=120000)


@app.get("/api/config", dependencies=[Depends(require_user)])
def api_get_config() -> Dict[str, Any]:
    return bot_config.get_config()


@app.post("/api/config", dependencies=[Depends(require_user)])
def api_set_config(req: ConfigRequest) -> Dict[str, Any]:
    data = {k: v for k, v in req.dict().items() if v is not None}
    ok = bot_config.set_config(data)
    return {"ok": ok, "config": bot_config.get_config()}


class MensagemRapidaRequest(BaseModel):
    titulo: str = Field("", max_length=60)
    texto: str = Field(..., min_length=1, max_length=4096)


@app.get("/api/mensagens-rapidas", dependencies=[Depends(require_user)])
def api_mr_listar() -> Dict[str, Any]:
    return {"itens": quick_replies.listar()}


@app.post("/api/mensagens-rapidas", dependencies=[Depends(require_user)])
def api_mr_criar(req: MensagemRapidaRequest) -> Dict[str, Any]:
    qid = quick_replies.criar(req.titulo, req.texto)
    return {"ok": bool(qid), "id": qid}


@app.delete("/api/mensagens-rapidas/{qid}", dependencies=[Depends(require_user)])
def api_mr_deletar(qid: str) -> Dict[str, Any]:
    return {"ok": quick_replies.deletar(qid)}


@app.post("/api/conversas/{jid}/enviar", dependencies=[Depends(require_user)])
def api_enviar(jid: str, req: EnviarRequest) -> Dict[str, Any]:
    if not BOT_URL:
        raise HTTPException(status_code=500, detail="BOT_URL nao configurado no backend")
    headers = {"X-Internal-Token": INTERNAL_API_TOKEN} if INTERNAL_API_TOKEN else {}
    try:
        r = requests.post(
            f"{BOT_URL}/api/whatsapp/send",
            json={"jid": jid, "text": req.text},
            headers=headers,
            timeout=25,
        )
    except requests.RequestException as e:
        raise HTTPException(status_code=502, detail=f"Falha ao falar com o bot: {e}") from e
    if r.status_code != 200:
        raise HTTPException(status_code=502, detail=f"Bot HTTP {r.status_code}: {r.text[:300]}")
    # Marca como lida ja que o atendente esta respondendo.
    conversations.mark_read(jid)
    return {"ok": True}


@app.post("/ask", response_model=AskResponse, dependencies=[Depends(require_user_or_service)])
def ask(req: AskRequest) -> AskResponse:
    cleanup_sessions_if_needed()

    session_id = (req.session_id or "").strip() or str(uuid.uuid4())
    state = sessions.get(session_id)
    if not state:
        state = SessionState()
        sessions[session_id] = state

    state.last_access = time.time()
    state.messages.append({"role": "user", "content": req.pergunta.strip()})

    # Keep only the last N messages.
    if len(state.messages) > MAX_HISTORY_MESSAGES:
        state.messages = state.messages[-MAX_HISTORY_MESSAGES:]

    system_prompt = build_system_prompt(prompt_in_memory)
    answer = deepseek_chat(system_prompt=system_prompt, history_messages=state.messages)

    state.messages.append({"role": "assistant", "content": answer})
    if len(state.messages) > MAX_HISTORY_MESSAGES:
        state.messages = state.messages[-MAX_HISTORY_MESSAGES:]

    return AskResponse(resposta=answer, session_id=session_id)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False, access_log=False)

