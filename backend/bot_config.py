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
    "humanHandoffAutoReturnMinutes": 20,
    "inactivityEnabled": True,
    "inactivityFirstMinutes": 30,
    "inactivitySecondMinutes": 75,
    "inactivitySuspendMinutes": 120,
    "inactivityFirstMessage": "Oi! 🌿 Passando só para saber se você ainda gostaria de continuar. Quando puder, é só me responder — as informações que você já enviou continuam salvas, e retomamos de onde paramos.",
    "inactivitySecondMessage": "Oi! 🌿 Passando só para saber se você ainda gostaria de continuar. Quando puder, é só me responder — as informações que você já enviou continuam salvas, e retomamos de onde paramos.",
    "inactivitySuspendMessage": "O atendimento será suspenso internamente, sem enviar outra mensagem ao cliente.",
    "audioNoticeEnabled": True,
    "audioNoticeCooldownMinutes": 10,
    "audioNoticeText": "Para manter seus dados de reserva corretos, este atendimento automático recebe as informações por texto. Por favor, escreva sua dúvida ou continue pela página oficial:\n\nhttps://vagafogo.com.br/reservar",
}

_LEGACY_INACTIVITY_REMINDERS = {
    "oi so passando para saber se voce gostaria de continuar posso seguir de onde paramos e ajudar com sua duvida ou reserva",
    "ainda estou por aqui se quiser prosseguir e so me responder as informacoes que voce ja enviou continuam neste atendimento",
}
_LEGACY_AUDIO_NOTICES = {
    "para manter seus dados de reserva corretos este atendimento automatico recebe as informacoes por texto por favor escreva sua duvida ou continue pela pagina oficial https vagafogo com br reservar",
}


def _normalized_copy(value: Any) -> str:
    import unicodedata

    text = unicodedata.normalize("NFD", str(value or "").lower())
    text = "".join(char for char in text if unicodedata.category(char) != "Mn")
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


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
                    if k == "inactivitySecondMessage" and _normalized_copy(d[k]) in _LEGACY_INACTIVITY_REMINDERS:
                        cfg[k] = DEFAULTS[k]
                    elif k == "audioNoticeText" and _normalized_copy(d[k]) in _LEGACY_AUDIO_NOTICES:
                        cfg[k] = DEFAULTS[k]
                    else:
                        cfg[k] = d[k]
    except Exception as e:
        print(f"[config] get failed: {e}")
    return cfg


def set_config(data: Dict[str, Any]) -> bool:
    ref = _doc()
    if ref is None:
        return False
    payload: Dict[str, Any] = {}
    for k in ("typingEnabled", "inactivityEnabled", "audioNoticeEnabled"):
        if k in data:
            payload[k] = bool(data[k])
    for k in (
        "replyDelayMs",
        "typingMsPerChar",
        "typingMinMs",
        "typingMaxMs",
        "humanHandoffAutoReturnMinutes",
        "inactivityFirstMinutes",
        "inactivitySecondMinutes",
        "inactivitySuspendMinutes",
        "audioNoticeCooldownMinutes",
    ):
        if k in data and data[k] is not None:
            try:
                payload[k] = max(0, int(data[k]))
            except Exception:
                pass
    for k in ("inactivityFirstMessage", "inactivitySecondMessage", "inactivitySuspendMessage", "audioNoticeText"):
        if k in data:
            value = str(data[k] or "").strip()
            if value:
                payload[k] = value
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
