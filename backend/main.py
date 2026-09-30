import json
import os
import re
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Dict, List, Optional
from zoneinfo import ZoneInfo

import requests
import uvicorn
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

import firebase_store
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
# Backend principal: unico servico autorizado a ler/gravar reservas, pagamentos
# e leads comerciais. O Firebase deste agente continua isolado e inalterado.
VAGAFOGO_API_URL = os.getenv("VAGAFOGO_API_URL", "").rstrip("/")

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
    messages: List[Dict[str, Any]] = field(default_factory=list)
    last_access: float = field(default_factory=lambda: time.time())
    payment_idempotency_key: str = field(default_factory=lambda: f"agent-pix-{uuid.uuid4()}")
    outbound_media: Optional[Dict[str, str]] = None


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


AGENT_TOOLS: List[Dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "listar_experiencias",
            "description": "Lista experiencias, precos, horarios, regras e perguntas atuais diretamente do sistema Vagafogo.",
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "consultar_disponibilidade",
            "description": "Valida data, horario, vagas e calcula o valor antes de oferecer pagamento.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pacoteId": {"type": "string"},
                    "data": {"type": "string", "description": "Data YYYY-MM-DD"},
                    "horario": {"type": "string", "description": "Horario HH:MM"},
                    "adultos": {"type": "integer", "minimum": 0},
                    "bariatrica": {"type": "integer", "minimum": 0},
                    "criancas": {"type": "integer", "minimum": 0},
                    "naoPagantes": {"type": "integer", "minimum": 0},
                },
                "required": ["pacoteId", "data", "horario", "adultos", "bariatrica", "criancas", "naoPagantes"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "criar_pix",
            "description": "Cria a pre-reserva e a cobranca PIX somente depois de o cliente confirmar todos os dados e o valor.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pacoteId": {"type": "string"},
                    "data": {"type": "string"},
                    "horario": {"type": "string"},
                    "adultos": {"type": "integer", "minimum": 0},
                    "bariatrica": {"type": "integer", "minimum": 0},
                    "criancas": {"type": "integer", "minimum": 0},
                    "naoPagantes": {"type": "integer", "minimum": 0},
                    "nome": {"type": "string"},
                    "email": {"type": "string"},
                    "cpf": {"type": "string"},
                    "telefone": {"type": "string"},
                    "temPet": {"type": "boolean"},
                    "whatsappMarketingOptIn": {"type": "boolean"},
                    "perguntasPersonalizadas": {"type": "array", "items": {"type": "object"}},
                },
                "required": ["pacoteId", "data", "horario", "adultos", "bariatrica", "criancas", "naoPagantes", "nome", "email", "cpf", "temPet", "whatsappMarketingOptIn", "perguntasPersonalizadas"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "gerar_link_cartao",
            "description": "Gera um link do site ja com experiencia, data e horario selecionados. Nunca colete numero, validade ou CVV no WhatsApp.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pacoteId": {"type": "string"},
                    "data": {"type": "string"},
                    "horario": {"type": "string"},
                },
                "required": ["pacoteId", "data", "horario"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "registrar_lead",
            "description": "Registra somente o resumo estruturado do atendimento; nunca salva a conversa bruta.",
            "parameters": {
                "type": "object",
                "properties": {
                    "telefone": {"type": "string"},
                    "nome": {"type": "string"},
                    "email": {"type": "string"},
                    "etapa": {"type": "string"},
                    "resultado": {"type": "string"},
                    "motivo": {"type": "string"},
                    "pacoteIds": {"type": "array", "items": {"type": "string"}},
                    "atividades": {"type": "array", "items": {"type": "string"}},
                    "dataDesejada": {"type": "string"},
                    "horarioDesejado": {"type": "string"},
                    "participantes": {"type": "integer", "minimum": 0},
                    "valorEstimado": {"type": "number", "minimum": 0},
                    "formaPagamento": {"type": "string"},
                    "reservaId": {"type": "string"},
                    "pagamentoId": {"type": "string"},
                    "marketingOptIn": {"type": "boolean"},
                    "proximaAcao": {"type": "string"},
                    "resumo": {"type": "string"},
                },
                "required": ["etapa", "resultado", "marketingOptIn", "resumo"],
                "additionalProperties": False,
            },
        },
    },
]


def _vagafogo_request(method: str, path: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    if not VAGAFOGO_API_URL:
        raise RuntimeError("VAGAFOGO_API_URL nao configurada")
    headers = {"Accept": "application/json"}
    if INTERNAL_API_TOKEN:
        headers["X-Internal-Token"] = INTERNAL_API_TOKEN
    try:
        response = requests.request(
            method,
            f"{VAGAFOGO_API_URL}{path}",
            headers=headers,
            json=payload,
            timeout=90,
        )
    except requests.RequestException as exc:
        raise RuntimeError(f"Vagafogo indisponivel: {exc}") from exc
    try:
        data = response.json()
    except Exception:
        data = {"error": response.text[:400]}
    if response.status_code >= 400:
        raise RuntimeError(str(data.get("error") or data)[:500])
    return data


def _phone_from_session(session_id: str) -> str:
    if not session_id.startswith("whatsapp_"):
        return ""
    match = re.search(r"(\d{10,15})", session_id[len("whatsapp_"):])
    return match.group(1) if match else ""


def _execute_agent_tool(
    name: str,
    arguments: Dict[str, Any],
    state: SessionState,
    session_id: str,
    mode: str,
) -> Dict[str, Any]:
    if name == "listar_experiencias":
        return _vagafogo_request("GET", "/internal/agente/ferramentas/pacotes")
    if name == "consultar_disponibilidade":
        return _vagafogo_request("POST", "/internal/agente/ferramentas/disponibilidade", arguments)
    if name == "gerar_link_cartao":
        return _vagafogo_request("POST", "/internal/agente/ferramentas/link-cartao", {
            **arguments,
            "sessionId": session_id,
            "telefone": _phone_from_session(session_id),
        })
    if name == "registrar_lead":
        if mode != "whatsapp":
            return {"registrado": False, "modo": "simulacao", "lead": {**arguments, "sessionId": session_id}}
        lead_payload = {**arguments, "sessionId": session_id}
        lead_payload["telefone"] = str(arguments.get("telefone") or _phone_from_session(session_id))
        return _vagafogo_request("POST", "/internal/agente/ferramentas/lead", lead_payload)
    if name == "criar_pix":
        availability = _vagafogo_request("POST", "/internal/agente/ferramentas/disponibilidade", arguments)
        if not availability.get("disponivel"):
            return {"criado": False, "disponibilidade": availability}
        if mode != "whatsapp":
            return {"criado": False, "modo": "simulacao", "disponibilidade": availability}
        participants = sum(max(0, int(arguments.get(key) or 0)) for key in ("adultos", "bariatrica", "criancas", "naoPagantes"))
        package = availability.get("pacote") or {}
        payload = {
            **arguments,
            "sessionId": session_id,
            "telefone": str(arguments.get("telefone") or _phone_from_session(session_id)),
            "idempotencyKey": state.payment_idempotency_key,
            "valor": availability.get("valor"),
            "atividade": package.get("nome") or "Experiencia Vagafogo",
            "participantes": participants,
            "naoPagante": arguments.get("naoPagantes", 0),
            "pacoteIds": [arguments.get("pacoteId")],
            "horariosPorPacote": {str(arguments.get("pacoteId")): arguments.get("horario")},
        }
        result = _vagafogo_request("POST", "/internal/agente/ferramentas/criar-pix", payload)
        charge_value = result.get("cobranca")
        charge: Dict[str, Any] = charge_value if isinstance(charge_value, dict) else {}
        qr_image = str(charge.pop("qrCodeImage", "") or "")
        if qr_image:
            state.outbound_media = {"type": "image", "dataUrl": qr_image, "filename": "pix-vagafogo.png"}
        return result
    return {"error": "ferramenta_desconhecida"}


def deepseek_chat(
    system_prompt: str,
    history_messages: List[Dict[str, Any]],
    state: SessionState,
    session_id: str,
    mode: str,
) -> str:
    if not DEEPSEEK_API_KEY:
        raise HTTPException(status_code=500, detail="DEEPSEEK_API_KEY not configured")
    headers = {"Authorization": f"Bearer {DEEPSEEK_API_KEY}", "Content-Type": "application/json"}
    url = f"{DEEPSEEK_BASE_URL}/chat/completions"
    messages: List[Dict[str, Any]] = [{"role": "system", "content": system_prompt}] + list(history_messages)

    for _round in range(6):
        payload = {
            "model": DEEPSEEK_MODEL,
            "messages": messages,
            "tools": AGENT_TOOLS,
            "tool_choice": "auto",
            "max_tokens": DEEPSEEK_MAX_TOKENS,
            "temperature": DEEPSEEK_TEMPERATURE,
        }
        last_error: Optional[str] = None
        response = None
        for attempt in range(3):
            try:
                response = requests.post(url, headers=headers, json=payload, timeout=DEEPSEEK_TIMEOUT_S)
                break
            except requests.exceptions.ConnectionError as exc:
                last_error = str(exc)
                if attempt == 2:
                    raise HTTPException(status_code=502, detail=f"DeepSeek request failed: {last_error}") from exc
            except requests.RequestException as exc:
                raise HTTPException(status_code=502, detail=f"DeepSeek request failed: {exc}") from exc
        if response is None or response.status_code != 200:
            detail = response.text[:400] if response is not None else (last_error or "sem resposta")
            raise HTTPException(status_code=502, detail=f"DeepSeek HTTP {getattr(response, 'status_code', 502)}: {detail}")
        try:
            choice = response.json()["choices"][0]
            message = choice["message"]
        except Exception as exc:
            raise HTTPException(status_code=502, detail="Invalid DeepSeek response format") from exc

        tool_calls = message.get("tool_calls") or []
        if tool_calls:
            messages.append({
                "role": "assistant",
                "content": message.get("content") or "",
                "tool_calls": tool_calls,
            })
            for tool_call in tool_calls:
                function = tool_call.get("function") or {}
                try:
                    arguments = json.loads(function.get("arguments") or "{}")
                    if not isinstance(arguments, dict):
                        arguments = {}
                    result = _execute_agent_tool(str(function.get("name") or ""), arguments, state, session_id, mode)
                except Exception as exc:
                    result = {"error": str(exc)[:500]}
                messages.append({
                    "role": "tool",
                    "tool_call_id": tool_call.get("id"),
                    "content": json.dumps(result, ensure_ascii=False, default=str),
                })
            continue

        content = str(message.get("content") or "").strip()
        if content:
            return content
        if choice.get("finish_reason") == "length":
            raise HTTPException(status_code=502, detail="Resposta da IA excedeu o limite configurado")
        raise HTTPException(status_code=502, detail="DeepSeek retornou conteudo vazio")

    raise HTTPException(status_code=502, detail="Limite de chamadas de ferramentas excedido")


def build_system_prompt(user_prompt: str) -> str:
    # Provide time context without overriding the user-defined prompt.
    now_sp = datetime.now(ZoneInfo("America/Sao_Paulo"))
    return (
        f"{user_prompt.strip()}\n\n"
        f"[Contexto]\n"
        f"- Data/hora atual (America/Sao_Paulo): {now_sp.isoformat(timespec='seconds')}\n"
        f"- Canal: WhatsApp\n"
        f"- Voce pode concluir reservas usando as ferramentas conectadas ao sistema oficial.\n"
        f"- Nunca invente preco, horario ou vaga: consulte as ferramentas.\n"
        f"- Antes do PIX, repita experiencia, data, horario, participantes, valor e dados do cliente e obtenha confirmacao explicita.\n"
        f"- Nunca solicite numero, validade ou CVV do cartao; para cartao, envie somente o link seguro do site.\n"
        f"- Separe consentimento operacional de marketing. Marketing so e true com aceite explicito.\n"
        f"- O telefone do WhatsApp ja esta disponivel pela sessao; nao obrigue o cliente a repeti-lo.\n"
        f"- Antes de cada resposta final em que houver dados comerciais suficientes, atualize o lead estruturado. O mesmo registro e atualizado por telefone, sem duplicar.\n"
        f"- Registre apenas o lead estruturado; nao copie nem resuma a conversa palavra por palavra.\n"
    )


class AskRequest(BaseModel):
    pergunta: str = Field(..., min_length=1)
    session_id: Optional[str] = None
    mode: str = Field("test", pattern="^(test|whatsapp)$")


class AskResponse(BaseModel):
    resposta: str
    session_id: str
    media: Optional[Dict[str, str]] = None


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
        "vagafogo_tools_configured": bool(VAGAFOGO_API_URL and INTERNAL_API_TOKEN),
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


@app.get("/api/prompt", dependencies=[Depends(require_user_or_service)])
def get_prompt() -> Dict[str, str]:
    global prompt_in_memory
    return {"prompt": prompt_in_memory}


@app.post("/api/prompt", dependencies=[Depends(require_user_or_service)])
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
    raise HTTPException(status_code=410, detail="Historico permanente desativado; use as sessoes efemeras do gateway")


@app.get("/api/conversas/{jid}/mensagens", dependencies=[Depends(require_user)])
def api_mensagens(jid: str, after: int = 0) -> Dict[str, Any]:
    raise HTTPException(status_code=410, detail="Historico permanente desativado; use as sessoes efemeras do gateway")


@app.post("/api/conversas/{jid}/status", dependencies=[Depends(require_user)])
def api_set_status(jid: str, req: StatusRequest) -> Dict[str, Any]:
    raise HTTPException(status_code=410, detail="Controle de contatos movido para o gateway do WhatsApp")


@app.post("/api/conversas/{jid}/lida", dependencies=[Depends(require_user)])
def api_lida(jid: str) -> Dict[str, Any]:
    raise HTTPException(status_code=410, detail="Historico permanente desativado")


@app.get("/api/conversas/{jid}/audio/{audio_id}", dependencies=[Depends(require_user)])
def api_audio(jid: str, audio_id: str) -> Dict[str, Any]:
    raise HTTPException(status_code=410, detail="Armazenamento permanente de audio desativado")


class ConfigRequest(BaseModel):
    typingEnabled: Optional[bool] = None
    replyDelayMs: Optional[int] = Field(None, ge=0, le=60000)
    typingMsPerChar: Optional[int] = Field(None, ge=0, le=2000)
    typingMinMs: Optional[int] = Field(None, ge=0, le=60000)
    typingMaxMs: Optional[int] = Field(None, ge=0, le=120000)


@app.get("/api/config", dependencies=[Depends(require_user_or_service)])
def api_get_config() -> Dict[str, Any]:
    return bot_config.get_config()


@app.post("/api/config", dependencies=[Depends(require_user_or_service)])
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
    state.outbound_media = None
    state.messages.append({"role": "user", "content": req.pergunta.strip()})

    # Keep only the last N messages.
    if len(state.messages) > MAX_HISTORY_MESSAGES:
        state.messages = state.messages[-MAX_HISTORY_MESSAGES:]

    system_prompt = build_system_prompt(prompt_in_memory)
    answer = deepseek_chat(
        system_prompt=system_prompt,
        history_messages=state.messages,
        state=state,
        session_id=session_id,
        mode=req.mode,
    )

    state.messages.append({"role": "assistant", "content": answer})
    if len(state.messages) > MAX_HISTORY_MESSAGES:
        state.messages = state.messages[-MAX_HISTORY_MESSAGES:]

    return AskResponse(resposta=answer, session_id=session_id, media=state.outbound_media)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False, access_log=False)

