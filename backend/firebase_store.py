"""
Firestore-backed storage for the Atom Chatbot prompt.

Credentials are read from the environment so the same code works locally and on
Railway/containers without bundling a key file:

  - FIREBASE_SERVICE_ACCOUNT   Service account JSON (raw JSON, base64, or a file path)
  - GOOGLE_APPLICATION_CREDENTIALS  Path to a service account JSON (alternative)
  - FIREBASE_PROJECT_ID        (optional) explicit project id
  - FIREBASE_PROMPT_DOC        (optional) "collection/document" path, default "atom_chatbot/prompt"

If nothing is configured (or firebase-admin is missing), every function degrades
gracefully and the caller falls back to local disk.
"""

import os
import json
import base64
from typing import Any, Dict, Optional

try:
    import firebase_admin
    from firebase_admin import credentials, firestore
    _FIREBASE_AVAILABLE = True
except Exception:  # pragma: no cover - import guard
    firebase_admin = None
    credentials = None
    firestore = None
    _FIREBASE_AVAILABLE = False


_db = None
_init_attempted = False
_init_error = None  # motivo do fallback, para diagnostico

PROMPT_DOC_PATH = (os.getenv("FIREBASE_PROMPT_DOC", "atom_chatbot/prompt") or "").strip("/")


def _strip_quotes(s: str) -> str:
    s = s.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        s = s[1:-1].strip()
    return s


def _load_service_account() -> Optional[dict]:
    raw = (os.getenv("FIREBASE_SERVICE_ACCOUNT", "") or "").strip()
    if raw:
        raw = _strip_quotes(raw)
        # JSON cru colado direto.
        if raw.startswith("{"):
            return json.loads(raw)
        # Caminho para um arquivo JSON.
        if os.path.isfile(raw):
            with open(raw, "r", encoding="utf-8") as f:
                return json.load(f)
        # Senao, base64 (tolerante a espacos/quebras e padding faltando).
        b64 = "".join(raw.split())
        b64 += "=" * (-len(b64) % 4)
        decoded = base64.b64decode(b64).decode("utf-8")
        return json.loads(decoded)

    # Sem o blob: monta a credencial a partir de variaveis separadas.
    project_id = (os.getenv("FIREBASE_PROJECT_ID", "") or "").strip()
    client_email = _strip_quotes(os.getenv("FIREBASE_CLIENT_EMAIL", "") or "")
    private_key = os.getenv("FIREBASE_PRIVATE_KEY", "") or ""
    if project_id and client_email and private_key:
        private_key = _strip_quotes(private_key).replace("\\n", "\n")
        return {
            "type": "service_account",
            "project_id": project_id,
            "private_key": private_key,
            "client_email": client_email,
            "token_uri": "https://oauth2.googleapis.com/token",
        }
    return None


def init():
    """Initialize Firestore once. Returns the client or None (disk fallback)."""
    global _db, _init_attempted, _init_error
    if _init_attempted:
        return _db
    _init_attempted = True

    if not _FIREBASE_AVAILABLE:
        _init_error = "firebase-admin nao instalado"
        print("[firebase] firebase-admin not installed; using local disk fallback.")
        return None

    try:
        project_id = (os.getenv("FIREBASE_PROJECT_ID", "") or "").strip() or None
        sa = _load_service_account()
        opts = {"projectId": project_id} if project_id else None

        if not firebase_admin._apps:
            if sa is not None:
                firebase_admin.initialize_app(credentials.Certificate(sa), opts)
            elif os.getenv("GOOGLE_APPLICATION_CREDENTIALS"):
                firebase_admin.initialize_app(credentials.ApplicationDefault(), opts)
            else:
                _init_error = "sem credenciais (FIREBASE_SERVICE_ACCOUNT/GOOGLE_APPLICATION_CREDENTIALS vazios)"
                print("[firebase] No credentials configured; using local disk fallback.")
                return None

        _db = firestore.client()
        _init_error = None
        print("[firebase] Firestore connected.")
    except Exception as e:
        _init_error = f"{type(e).__name__}: {str(e)[:200]}"
        print(f"[firebase] init failed ({e}); using local disk fallback.")
        _db = None
    return _db


def enabled() -> bool:
    return init() is not None


def _sa_env_format() -> str:
    raw = (os.getenv("FIREBASE_SERVICE_ACCOUNT", "") or "").strip()
    if not raw:
        return "vazio"
    raw = _strip_quotes(raw)
    if raw.startswith("{"):
        return "json"
    if os.path.isfile(raw):
        return "arquivo"
    try:
        b64 = "".join(raw.split())
        b64 += "=" * (-len(b64) % 4)
        base64.b64decode(b64)
        return "base64"
    except Exception:
        return "invalido"


def _has_separate_vars() -> bool:
    return bool(
        (os.getenv("FIREBASE_PROJECT_ID", "") or "").strip()
        and (os.getenv("FIREBASE_CLIENT_EMAIL", "") or "").strip()
        and (os.getenv("FIREBASE_PRIVATE_KEY", "") or "").strip()
    )


def diagnostics() -> dict:
    """Resumo sem segredos do estado do Firebase, para troubleshooting."""
    connected = init() is not None
    project_id = None
    try:
        sa = _load_service_account()
        if sa:
            project_id = sa.get("project_id")
    except Exception:
        project_id = None
    if not project_id:
        project_id = (os.getenv("FIREBASE_PROJECT_ID", "") or "").strip() or None
    has_blob = bool((os.getenv("FIREBASE_SERVICE_ACCOUNT", "") or "").strip())
    return {
        "lib_instalada": _FIREBASE_AVAILABLE,
        "metodo": "blob" if has_blob else ("vars_separadas" if _has_separate_vars() else "nenhum"),
        "service_account_presente": has_blob,
        "service_account_formato": _sa_env_format(),
        "vars_separadas_presentes": _has_separate_vars(),
        "google_app_creds_presente": bool(os.getenv("GOOGLE_APPLICATION_CREDENTIALS")),
        "project_id": project_id,
        "prompt_doc": PROMPT_DOC_PATH,
        "conectado": connected,
        "erro": _init_error,
    }


def _doc_ref():
    db = init()
    if db is None:
        return None
    parts = PROMPT_DOC_PATH.split("/")
    if len(parts) != 2 or not all(parts):
        parts = ["atom_chatbot", "prompt"]
    return db.collection(parts[0]).document(parts[1])


def get_prompt_record() -> Optional[Dict[str, Any]]:
    """Return the stored prompt record, or None if unavailable/empty."""
    ref = _doc_ref()
    if ref is None:
        return None
    try:
        snap = ref.get()
        if snap.exists:
            data = snap.to_dict() or {}
            text = data.get("text")
            if isinstance(text, str) and text.strip():
                return {
                    "text": text,
                    "version": str(data.get("prompt_version") or "").strip(),
                }
        return None
    except Exception as e:
        print(f"[firebase] get_prompt_record failed: {e}")
        return None


def get_prompt() -> Optional[str]:
    """Return only the stored prompt text for backwards compatibility."""
    record = get_prompt_record()
    return record["text"] if record else None


def set_prompt(text: str, version: str = "") -> bool:
    """Persist the prompt. Returns True on success."""
    ref = _doc_ref()
    if ref is None:
        return False
    try:
        payload = {
            "text": text,
            "updated_at": firestore.SERVER_TIMESTAMP,
        }
        if version:
            payload["prompt_version"] = version
        ref.set(payload)
        return True
    except Exception as e:
        print(f"[firebase] set_prompt failed: {e}")
        return False
