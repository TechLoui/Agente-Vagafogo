"""
Leitura/escrita das conversas (inbox) no Firestore, para o painel.

Otimizado para custo:
- A LISTA de conversas fica em cache na memoria do backend e so e atualizada de
  forma INCREMENTAL (apenas o que mudou desde a ultima leitura). O front pode
  fazer polling no backend a vontade (nao custa Firestore) — quem fala com o
  Firestore e o backend, com pouca frequencia.
- Circuit breaker: se o Firestore devolver 429 (quota), o backend para de bater
  nele por um tempo e serve o cache, em vez de martelar.
- Mensagens sao lidas de forma incremental (apenas as novas, via cursor "after").
"""

import os
import threading
import time
from typing import Any, Dict, List

import firebase_store

try:
    from firebase_admin import firestore
except Exception:  # pragma: no cover
    firestore = None


COLLECTION = (os.getenv("CONVERSATIONS_COLLECTION", "conversas") or "conversas").strip() or "conversas"

_LOCK = threading.Lock()
_LIST_TTL_MS = 5000        # rele a lista no maximo a cada 5s
_COOLDOWN_MS = 60000       # apos 429, pausa chamadas ao Firestore por 60s

_conv_items: Dict[str, Dict[str, Any]] = {}
_conv_last_updated = 0
_conv_fetched_at = 0
_conv_inited = False
_cooldown_until = 0


def _fix_id(jid: str) -> str:
    return jid.replace("/", "__").replace(":", "-")


def _col():
    db = firebase_store.init()
    if db is None:
        return None
    return db.collection(COLLECTION)


def _is_quota_error(e: Exception) -> bool:
    s = str(e)
    return "429" in s or "Quota" in s or "RESOURCE_EXHAUSTED" in s


def _now_ms() -> int:
    return int(time.time() * 1000)


def _sorted_conv(limit: int) -> List[Dict[str, Any]]:
    with _LOCK:
        items = list(_conv_items.values())
    items.sort(key=lambda d: d.get("lastMessageAt") or 0, reverse=True)
    return items[:limit]


def list_conversations(limit: int = 200) -> List[Dict[str, Any]]:
    """Lista as conversas servindo do cache; atualiza incrementalmente do Firestore."""
    global _conv_last_updated, _conv_fetched_at, _conv_inited, _cooldown_until
    now = _now_ms()
    c = _col()
    if c is None or firestore is None:
        return _sorted_conv(limit)

    with _LOCK:
        fresh = _conv_inited and (now - _conv_fetched_at < _LIST_TTL_MS)
        cooling = now < _cooldown_until
        inited = _conv_inited
        last_updated = _conv_last_updated
    if fresh or cooling:
        return _sorted_conv(limit)

    try:
        if not inited:
            # Carga inicial: as conversas mais recentes.
            q = c.order_by("lastMessageAt", direction=firestore.Query.DESCENDING).limit(limit)
        else:
            # Incremental: so o que mudou desde a ultima leitura.
            q = c.where("updatedAt", ">", last_updated).order_by("updatedAt")
        docs = list(q.stream())
        with _LOCK:
            for doc in docs:
                d = doc.to_dict() or {}
                d["id"] = doc.id
                _conv_items[doc.id] = d
                up = d.get("updatedAt") or 0
                if up > _conv_last_updated:
                    _conv_last_updated = up
            _conv_inited = True
            _conv_fetched_at = now
    except Exception as e:
        if _is_quota_error(e):
            with _LOCK:
                _cooldown_until = _now_ms() + _COOLDOWN_MS
        print(f"[conv] list failed: {e}")
    return _sorted_conv(limit)


def get_messages(jid: str, after: int = 0, limit: int = 500) -> List[Dict[str, Any]]:
    """Mensagens da conversa. Com 'after' (ms), retorna apenas as novas (incremental)."""
    global _cooldown_until
    now = _now_ms()
    if now < _cooldown_until:
        return []  # em cooldown: nao bate no Firestore
    c = _col()
    if c is None or firestore is None:
        return []
    try:
        msgs = c.document(_fix_id(jid)).collection("mensagens")
        q = msgs.where("ts", ">", int(after or 0)).order_by("ts").limit(limit)
        out: List[Dict[str, Any]] = []
        for doc in q.stream():
            d = doc.to_dict() or {}
            d["id"] = doc.id
            out.append(d)
        return out
    except Exception as e:
        if _is_quota_error(e):
            _cooldown_until = _now_ms() + _COOLDOWN_MS
        print(f"[conv] messages failed: {e}")
        return []


def set_status(jid: str, status: str) -> bool:
    c = _col()
    if c is None:
        return False
    status = "human" if status == "human" else "bot"
    try:
        c.document(_fix_id(jid)).set(
            {"jid": jid, "status": status, "updatedAt": _now_ms()},
            merge=True,
        )
        return True
    except Exception as e:
        print(f"[conv] set_status failed: {e}")
        return False


def get_audio(jid: str, audio_id: str):
    """Retorna o base64 do audio (remontando os pedaços), ou None."""
    global _cooldown_until
    if _now_ms() < _cooldown_until:
        return None
    c = _col()
    if c is None:
        return None
    try:
        ref = c.document(_fix_id(jid)).collection("audios").document(_fix_id(audio_id))
        meta = ref.get()
        if not meta.exists:
            return None
        data = meta.to_dict() or {}
        count = data.get("count")
        if not count:
            return data.get("data")
        parts = []
        for i in range(int(count)):
            ch = ref.collection("chunks").document(str(i)).get()
            if ch.exists:
                parts.append((ch.to_dict() or {}).get("data", ""))
        return "".join(parts) if parts else None
    except Exception as e:
        if _is_quota_error(e):
            _cooldown_until = _now_ms() + _COOLDOWN_MS
        print(f"[conv] get_audio failed: {e}")
        return None


def mark_read(jid: str) -> bool:
    c = _col()
    if c is None:
        return False
    try:
        c.document(_fix_id(jid)).set({"unread": 0, "updatedAt": _now_ms()}, merge=True)
        return True
    except Exception as e:
        print(f"[conv] mark_read failed: {e}")
        return False
