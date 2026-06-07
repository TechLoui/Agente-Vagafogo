"""
Leitura/escrita das conversas (inbox) no Firestore, para o painel.

Reusa a conexao do firebase_store (admin SDK). O bot escreve as mensagens; o
backend le para o painel e altera o status (assumir/devolver) + marca como lida.
"""

import os
import time
from typing import Any, Dict, List

import firebase_store

try:
    from firebase_admin import firestore
except Exception:  # pragma: no cover
    firestore = None


COLLECTION = (os.getenv("CONVERSATIONS_COLLECTION", "conversas") or "conversas").strip() or "conversas"


def _fix_id(jid: str) -> str:
    return jid.replace("/", "__").replace(":", "-")


def _col():
    db = firebase_store.init()
    if db is None:
        return None
    return db.collection(COLLECTION)


def list_conversations(limit: int = 100) -> List[Dict[str, Any]]:
    c = _col()
    if c is None or firestore is None:
        return []
    try:
        q = c.order_by("lastMessageAt", direction=firestore.Query.DESCENDING).limit(limit)
        out: List[Dict[str, Any]] = []
        for doc in q.stream():
            d = doc.to_dict() or {}
            d["id"] = doc.id
            out.append(d)
        return out
    except Exception as e:
        print(f"[conv] list failed: {e}")
        return []


def get_messages(jid: str, limit: int = 300) -> List[Dict[str, Any]]:
    c = _col()
    if c is None or firestore is None:
        return []
    try:
        msgs = c.document(_fix_id(jid)).collection("mensagens")
        q = msgs.order_by("ts", direction=firestore.Query.ASCENDING).limit(limit)
        out: List[Dict[str, Any]] = []
        for doc in q.stream():
            d = doc.to_dict() or {}
            d["id"] = doc.id
            out.append(d)
        return out
    except Exception as e:
        print(f"[conv] messages failed: {e}")
        return []


def set_status(jid: str, status: str) -> bool:
    c = _col()
    if c is None:
        return False
    status = "human" if status == "human" else "bot"
    try:
        c.document(_fix_id(jid)).set(
            {"jid": jid, "status": status, "updatedAt": int(time.time() * 1000)},
            merge=True,
        )
        return True
    except Exception as e:
        print(f"[conv] set_status failed: {e}")
        return False


def get_audio(jid: str, audio_id: str):
    """Retorna o base64 do audio (remontando os pedaços), ou None."""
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
            # Compatibilidade: formato antigo (campo unico "data").
            return data.get("data")
        parts = []
        for i in range(int(count)):
            ch = ref.collection("chunks").document(str(i)).get()
            if ch.exists:
                parts.append((ch.to_dict() or {}).get("data", ""))
        return "".join(parts) if parts else None
    except Exception as e:
        print(f"[conv] get_audio failed: {e}")
        return None


def mark_read(jid: str) -> bool:
    c = _col()
    if c is None:
        return False
    try:
        c.document(_fix_id(jid)).set({"unread": 0}, merge=True)
        return True
    except Exception as e:
        print(f"[conv] mark_read failed: {e}")
        return False
