"""Configuracoes ajustaveis do bot (tempo de resposta / digitacao), no Firestore."""

import os
import re
from typing import Any, Dict
from zoneinfo import ZoneInfo

import firebase_store

COLLECTION = (os.getenv("CONFIG_COLLECTION", "atom_chatbot") or "atom_chatbot").strip() or "atom_chatbot"
DOC = (os.getenv("CONFIG_DOC", "config") or "config").strip() or "config"

DEFAULTS: Dict[str, Any] = {
    "typingEnabled": True,
    # Janela de silencio apos a ultima mensagem; cada nova mensagem reinicia-a.
    "replyDelayMs": 12000,
    "typingMsPerChar": 45,
    "typingMinMs": 1500,
    "typingMaxMs": 9000,
    "followupStartTime": "07:45",
    "followupEndTime": "18:00",
    "followupTimezone": "America/Sao_Paulo",
}


def _doc():
    db = firebase_store.init()
    if db is None:
        return None
    return db.collection(COLLECTION).document(DOC)


def get_config() -> Dict[str, Any]:
    cfg = dict(DEFAULTS)
    ref = _doc()
    if ref is None:
        return cfg
    try:
        snap = ref.get()
        if snap.exists:
            d = snap.to_dict() or {}
            for k in DEFAULTS:
                if k in d and d[k] is not None:
                    # Configuracoes antigas usavam zero como atraso posterior a
                    # inferencia. Agora zero significa usar a janela segura padrao.
                    if k == "replyDelayMs":
                        try:
                            if int(d[k]) <= 0:
                                continue
                        except (TypeError, ValueError):
                            continue
                    cfg[k] = d[k]
    except Exception as e:
        print(f"[config] get failed: {e}")
    return cfg


def set_config(data: Dict[str, Any]) -> bool:
    ref = _doc()
    if ref is None:
        return False
    payload: Dict[str, Any] = {}
    if "typingEnabled" in data:
        payload["typingEnabled"] = bool(data["typingEnabled"])
    for k in ("replyDelayMs", "typingMsPerChar", "typingMinMs", "typingMaxMs"):
        if k in data and data[k] is not None:
            try:
                payload[k] = max(0, int(data[k]))
            except Exception:
                pass
    for k in ("followupStartTime", "followupEndTime"):
        if k in data and re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", str(data[k] or "")):
            payload[k] = str(data[k])
    if "followupTimezone" in data:
        timezone = str(data["followupTimezone"] or "").strip()
        try:
            ZoneInfo(timezone)
            payload["followupTimezone"] = timezone
        except Exception:
            pass
    if not payload:
        return True
    try:
        ref.set(payload, merge=True)
        return True
    except Exception as e:
        print(f"[config] set failed: {e}")
        return False
