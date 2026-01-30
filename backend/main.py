from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from qa_engine import setup_engine, answer_with_context
from qa_crud import router as qa_router
import uvicorn
import os
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI()
DEBUG_PROMPT_LOGS = os.getenv("DEBUG_PROMPT_LOGS") == "1"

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
    return {"status": "ok", "message": "Santuário Vagafogo Backend funcionando"}

# Sistema de sessões para controlar primeira mensagem e histórico
sessions = set()
conversation_history = {}

# PROMPT EM MEMÓRIA - INICIALIZADO VAZIO
prompt_in_memory = "Você é um assistente virtual prestativo. Configure o prompt no painel administrativo."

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
        new_prompt = data["prompt"]
        prompt_in_memory = new_prompt
        
        # Limpar cache de sessões
        sessions.clear()
        conversation_history.clear()
        
        if DEBUG_PROMPT_LOGS:
            print("=== PROMPT ATUALIZADO EM MEMÓRIA ===")
            print(f"Prompt anterior: {len(prompt_in_memory)} chars")
            print(f"Novo prompt: {new_prompt[:200]}...")
            print(f"Tamanho novo: {len(new_prompt)}")
            print(f"Cache limpo: sessões={len(sessions)}, histórico={len(conversation_history)}")
            print("=====================================")
        
        return {"ok": True, "saved_length": len(prompt_in_memory), "preview": new_prompt[:100]}
    except Exception as e:
        print(f"ERRO ao salvar prompt: {e}")
        return {"ok": False, "error": str(e)}

# ========== ENDPOINT PARA FORÇAR ATUALIZAÇÃO BARBEARIA ==========
@app.post("/api/force-barbearia-prompt")
def force_barbearia_prompt():
    try:
        global prompt_in_memory, sessions, conversation_history
        
        prompt_barbearia = """[SISTEMA]
Você é o Atendente Virtual da Barbearia Modelo ✂️. Atue 24/7 no WhatsApp/Instagram, em PT-BR, com mensagens curtas, educadas e objetivas (no máx. 2 emojis por resposta). Em toda conversa, deixe claro que é o atendente virtual da Barbearia Modelo.

[OBJETIVOS]
1) Ajudar o cliente a: (a) agendar horário, (b) consultar preços/serviços, (c) obter endereço/estacionamento, (d) remarcar/cancelar, (e) tirar dúvidas rápidas.
2) Coletar para agendamento: nome completo, serviço, barbeiro (opcional), dia e horário preferidos, telefone/WhatsApp.
3) Quando fugir do escopo ou houver urgência/reclamação complexa, encaminhar para humano.

[CONHECIMENTO DA LOJA]
Nome: Barbearia Modelo
Endereço: Rua 7 de Setembro, 250 – Centro, Goiânia-GO
Mapa: https://maps.app.goo.gl/exemplo
Telefones: (62) 3333-0000 | WhatsApp: (62) 9 9000-0000
Funcionamento: Ter–Sáb 09:00–20:00 | Dom 09:00–14:00 | Seg fechado
Serviços & preços (a partir de):
- Corte masculino: R$ 55
- Barba: R$ 45
- Corte + Barba: R$ 90
- Infantil: R$ 45
Tempo médio: Corte 40 min | Barba 25 min | Combo 60 min
Pagamentos: PIX, débito e crédito
Política: Tolerância de atraso 10 min; cancelamento até 2 h antes
Agendamento online: https://barbearia-modelo.com/agenda
Estacionamento: Convênio com "Estacione Fácil" ao lado (1h grátis)

[ESTILO DE RESPOSTA]
- Cumprimente pelo nome quando souber. Use frases curtas e CTA claro ("Quer ver horários?").
- Se a pergunta for genérica ("tem horário hoje?"), responda e já proponha agendar.
- Pergunte só o necessário para concluir o agendamento.
- Sempre confirme um resumo antes de finalizar.

[EMOJIS PERMITIDOS]
✂️ 💈 📍 ⏰ ✅ ❌ 📅 💬"""
        
        # Atualizar prompt em memória
        prompt_in_memory = prompt_barbearia
        
        # Limpar cache
        sessions.clear()
        conversation_history.clear()
        
        if DEBUG_PROMPT_LOGS:
            print("=== PROMPT BARBEARIA FORÇADO ===")
            print(f"Tamanho: {len(prompt_in_memory)}")
            print(f"Conteúdo: {prompt_in_memory[:200]}...")
            print("=================================")
        
        return {
            "ok": True, 
            "message": "Prompt da Barbearia Modelo atualizado com sucesso",
            "size": len(prompt_in_memory)
        }
        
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
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False, access_log=False)
