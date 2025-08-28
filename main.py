from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from qa_engine import setup_engine, answer_with_context
from qa_crud import router as qa_router
import uvicorn
import os
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI()

# CORS Middleware (sempre antes das rotas)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "*",
        "https://lightgrey-lyrebird-872902.hostingersite.com",
        "http://localhost:3000",
        "http://localhost:5173"
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Registrar as rotas de CRUD
app.include_router(qa_router)

# Carrega os dados do CSV
qa_data = setup_engine()

def reload_engine():
    global qa_data, sessions, conversation_history
    qa_data = setup_engine()
    sessions.clear()  # Limpar sessões ao recarregar
    conversation_history.clear()  # Limpar históricos

def log_pergunta_sem_resposta(pergunta, resposta):
    import csv, os
    from datetime import datetime
    log_path = "data/perguntas_sem_resposta.csv"
    existe = os.path.exists(log_path)
    with open(log_path, "a", newline='', encoding="utf-8") as f:
        writer = csv.writer(f)
        if not existe:
            writer.writerow(["data_hora", "pergunta", "resposta"])
        writer.writerow([datetime.now().isoformat(), pergunta, resposta])

from typing import Optional

# Pydantic model para a pergunta
class Query(BaseModel):
    pergunta: str
    session_id: Optional[str] = None

# Rota raiz para healthcheck
@app.get("/")
def root():
    return {"status": "ok", "message": "Naga IA Backend funcionando"}

# Sistema de sessões para controlar primeira mensagem e histórico
sessions = set()
conversation_history = {}

# PROMPT EM MEMÓRIA - SEM ARQUIVO
prompt_in_memory = """Você é o atendente virtual do Vênus Prime Motel. Na PRIMEIRA mensagem da conversa, apresente-se como: "Boa noite! Você está falando com o atendimento do **Vênus Prime Motel**. Como posso ajudar? 😊"

Nas demais mensagens, responda APENAS à pergunta feita, sem se apresentar novamente. Seja direto, educado e profissional.

NUNCA repita: "Você está falando com o atendimento do Vênus Prime Motel". NUNCA se apresente novamente após a primeira mensagem.

Informações do motel: endereço BR-060, KM 380, Rio Verde – GO; localização no Maps: https://maps.app.goo.gl/qrz5cgiEts2RaMmD8; reservas apenas pelo Booking: https://www.booking.com/hotel/br/venus-prime-motel.pt-br.html; funcionamento 24h; check-in a partir das 14h e check-out até às 12h; no pernoite o café da manhã está incluído. As suítes disponíveis são Luxo, Gran Luxo, Caverna e 50 Tons, com valores e disponibilidade que devem sempre ser conferidos no Booking. As comodidades incluem recepção 24h, estacionamento gratuito, Wi-Fi, ar-condicionado, TV, restaurante, bar, serviço de quarto, suítes com hidromassagem e política pet friendly.

Use mensagens curtas, tom profissional, máximo um emoji por mensagem, negrito para destacar informações importantes.

VARIEDADE DE EMOJIS: Use emojis variados e contextuais como: 🏨🛌️💎✨🌟🔥💫🎯🏆🌙☀️🌅🌆🎉🎊💝🎁🚗🅿️📶💻📱🍽️🍳☕🥐🛁💧🌊🐾🐕🐈⬛❤️💕🌹🌺🌸🎈🎀🔑🚪🕐🕑🕒📍🗺️💰💳💸📞📧✅❌🔄🆕🆒🔥💯⭐🌈🎨🎪🎭🎬🎵🎶🎸🎤🎧🎮🎲🎯🎪🎨🎭

ANALISE O HISTÓRICO DA CONVERSA antes de responder. Se o cliente está agradecendo ("obrigado", "valeu", "certo") ou se despedindo, responda de forma educada SEM enviar links desnecessários.

REGRA PARA LINKS: Só envie o link do Booking quando o cliente EXPLICITAMENTE pedir o link, preços, reservas ou disponibilidade. NÃO envie links para agradecimentos ou despedidas.

Exemplos de respostas corretas:
- "Estamos na **BR-060, KM 380, Rio Verde – GO** 📍"
- "Temos suítes **Luxo, Gran Luxo, Caverna e 50 Tons** 🏨✨"
- "Funcionamento **24h** 🌙. Check-in às **14h** 🕐, check-out às **12h** 🕐"
- "**Wi-Fi gratuito** em todas as suítes 📶"
- "**Estacionamento gratuito** 🚗🅿️"
- "Todas com **hidromassagem** 🛁💧"
- "Somos **pet friendly** 🐾❤️"
- Para agradecimentos: "Disponha! Estamos aqui quando precisar 🌟"
- Para despedidas: "Até mais! Tenha uma ótima noite 🌙✨"""

# Endpoint inteligente
@app.post("/ask")
def ask(query: Query):
    try:
        # Gerar session_id se não fornecido ou vazio
        if not query.session_id or query.session_id == "":
            import uuid
            query.session_id = str(uuid.uuid4())
        
        # Verificar se é primeira mensagem da sessão
        primeira_mensagem = query.session_id not in sessions
        
        # Inicializar histórico se for nova sessão
        if query.session_id not in conversation_history:
            conversation_history[query.session_id] = []
        
        # Adicionar sessão ao conjunto
        sessions.add(query.session_id)
        
        # Obter histórico da conversa
        historico = conversation_history[query.session_id]
        
        resposta_obj = answer_with_context(qa_data, query.pergunta, primeira_mensagem, historico, prompt_in_memory)
        resposta = str(resposta_obj.text) if hasattr(resposta_obj, "text") else str(resposta_obj)
        
        # Adicionar pergunta e resposta ao histórico
        conversation_history[query.session_id].append(f"Cliente: {query.pergunta}")
        conversation_history[query.session_id].append(f"Atendente: {resposta}")
        
        # Limitar histórico a últimas 10 mensagens
        if len(conversation_history[query.session_id]) > 10:
            conversation_history[query.session_id] = conversation_history[query.session_id][-10:]
        
        return {"resposta": resposta, "session_id": query.session_id}
    except Exception as e:
        return {"resposta": f"Desculpe, não consegui processar sua pergunta no momento. Erro: {str(e)[:100]}"}



# ========== ENDPOINTS PARA PROMPT PERSONALIZADO ==========
@app.get("/api/prompt")
def get_prompt():
    global prompt_in_memory
    return {"prompt": prompt_in_memory}

@app.post("/api/prompt")
def save_prompt(data: dict):
    try:
        global prompt_in_memory, sessions, conversation_history
        
        # Salvar prompt em memória
        prompt_in_memory = data["prompt"]
        
        # Limpar cache de sessões
        sessions.clear()
        conversation_history.clear()
        
        print(f"=== PROMPT ATUALIZADO EM MEMÓRIA ===")
        print(f"Tamanho: {len(prompt_in_memory)}")
        print(f"Conteúdo: {prompt_in_memory[:200]}...")
        print(f"Cache limpo: sessões={len(sessions)}, histórico={len(conversation_history)}")
        print(f"=====================================")
        
        return {"ok": True, "saved_length": len(prompt_in_memory)}
    except Exception as e:
        print(f"ERRO ao salvar prompt: {e}")
        return {"ok": False, "error": str(e)}

# ========== ENDPOINT PARA FORÇAR ATUALIZAÇÃO ==========
@app.post("/api/force-update-prompt")
def force_update_prompt():
    try:
        import os
        os.makedirs("data", exist_ok=True)
        
        novo_prompt = """Você é o atendente virtual do Vênus Prime Motel. Na PRIMEIRA mensagem da conversa, apresente-se como: "Boa noite! Você está falando com o atendimento do **Vênus Prime Motel**. Como posso ajudar? 😊"

Nas demais mensagens, responda APENAS à pergunta feita, sem se apresentar novamente. Seja direto, educado e profissional.

NUNCA repita: "Você está falando com o atendimento do Vênus Prime Motel". NUNCA se apresente novamente após a primeira mensagem.

Informações do motel: endereço BR-060, KM 380, Rio Verde – GO; localização no Maps: https://maps.app.goo.gl/qrz5cgiEts2RaMmD8; reservas apenas pelo Booking: https://www.booking.com/hotel/br/venus-prime-motel.pt-br.html; funcionamento 24h; check-in a partir das 14h e check-out até às 12h; no pernoite o café da manhã está incluído. As suítes disponíveis são Luxo, Gran Luxo, Caverna e 50 Tons, com valores e disponibilidade que devem sempre ser conferidos no Booking. As comodidades incluem recepção 24h, estacionamento gratuito, Wi-Fi, ar-condicionado, TV, restaurante, bar, serviço de quarto, suítes com hidromassagem e política pet friendly.

Use mensagens curtas, tom profissional, máximo um emoji por mensagem, negrito para destacar informações importantes.

VARIEDADE DE EMOJIS: Use emojis variados e contextuais.

ANALISE O HISTÓRICO DA CONVERSA antes de responder. Se o cliente está agradecendo ou se despedindo, responda de forma educada SEM enviar links desnecessários.

REGRA PARA LINKS: Só envie o link do Booking quando o cliente EXPLICITAMENTE pedir o link, preços, reservas ou disponibilidade."""
        
        with open("data/prompt.txt", "w", encoding="utf-8") as f:
            f.write(novo_prompt)
        
        global sessions, conversation_history
        sessions.clear()
        conversation_history.clear()
        
        return {"ok": True, "message": "Prompt atualizado no servidor"}
        
    except Exception as e:
        return {"ok": False, "error": str(e)}

# ========== ENDPOINT DE DEBUG ==========
@app.get("/debug/memory-prompt")
def debug_memory_prompt():
    global prompt_in_memory
    return {
        "prompt_length": len(prompt_in_memory),
        "prompt_preview": prompt_in_memory[:300],
        "prompt_full": prompt_in_memory
    }

# ========== ENDPOINT PARA TESTAR RESPOSTA ==========
@app.post("/debug/test-response")
def test_response(data: dict):
    global prompt_in_memory
    pergunta = data.get("pergunta", "teste")
    
    # Simular resposta usando prompt atual
    prompt_final = f"""{prompt_in_memory}

Pergunta do cliente: {pergunta}

Sua resposta:"""
    
    return {
        "prompt_usado": prompt_in_memory[:200],
        "prompt_final": prompt_final[:500],
        "pergunta": pergunta
    }

# ========== NOVO ENDPOINT PARA RELOAD MANUAL ==========
@app.post("/reload")
def reload():
    reload_engine()
    return {"ok": True}

# (Opcional) Servir frontend localmente. Em produção, não precisa!
FRONTEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "../frontend"))
if os.path.exists(FRONTEND_DIR):
    app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="static")

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8000))
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False)
