"""Mensagens rapidas (respostas prontas) no Firestore."""

import time
from typing import Any, Dict, List

import firebase_store

COLLECTION = "mensagens_rapidas"


def _col():
    db = firebase_store.init()
    return db.collection(COLLECTION) if db is not None else None


def listar() -> List[Dict[str, Any]]:
    c = _col()
    if c is None:
        return []
    try:
        out: List[Dict[str, Any]] = []
        for doc in c.order_by("criadoEm").stream():
            d = doc.to_dict() or {}
            d["id"] = doc.id
            out.append(d)
        return out
    except Exception as e:
        print(f"[qr] listar: {e}")
        return []


def criar(titulo: str, texto: str) -> str:
    c = _col()
    if c is None:
        return ""
    try:
        ref = c.document()
        ref.set({
            "titulo": (titulo or "").strip()[:60],
            "texto": (texto or "").strip(),
            "criadoEm": int(time.time() * 1000),
        })
        return ref.id
    except Exception as e:
        print(f"[qr] criar: {e}")
        return ""


def deletar(qid: str) -> bool:
    c = _col()
    if c is None:
        return False
    try:
        c.document(qid).delete()
        return True
    except Exception as e:
        print(f"[qr] deletar: {e}")
        return False
