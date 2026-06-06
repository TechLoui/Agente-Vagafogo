import { useState, useRef, useEffect } from "react";
import { authedFetch } from "../api";

type Mensagem = {
  autor: "user" | "bot";
  texto: string;
};

export default function ChatTesteAgente() {
  const [mensagem, setMensagem] = useState("");
  const [historico, setHistorico] = useState<Mensagem[]>([]);
  const [erro, setErro] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const apiUrl = import.meta.env.VITE_API_URL || "http://localhost:8080";

  // Scroll automático ao adicionar novas mensagens
  useEffect(() => {
    if (chatRef.current) {
      chatRef.current.scrollTop = chatRef.current.scrollHeight;
    }
  }, [historico]);

  const enviarMensagem = async () => {
    if (!mensagem.trim()) return;

    const textoEnviado = mensagem;
    // Adiciona a mensagem do usuário no histórico
    setHistorico((h) => [...h, { autor: "user", texto: textoEnviado }]);
    setMensagem("");
    setErro(null);

    try {
      const res = await authedFetch(`${apiUrl}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pergunta: textoEnviado,
          session_id: sessionId || ""
        }),
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`HTTP ${res.status}: ${text}`);
      }

      const data = await res.json();

      // Salvar session_id se for a primeira mensagem
      if (data.session_id && !sessionId) {
        setSessionId(data.session_id);
      }

      // Extrair o texto da resposta corretamente
      let respostaTexto = data.resposta;
      if (typeof respostaTexto === 'object' && respostaTexto !== null) {
        respostaTexto = respostaTexto.text || JSON.stringify(respostaTexto);
      }

      if (!respostaTexto) {
        throw new Error("Resposta vazia do servidor");
      }

      setHistorico((h) => [...h, { autor: "bot", texto: String(respostaTexto) }]);
    } catch (e: any) {
      console.error("Erro ao enviar mensagem:", e);
      setErro(e.message);
      setHistorico((h) => [
        ...h,
        { autor: "bot", texto: "Erro ao conectar com o servidor." },
      ]);
    }
  };

  return (
    <div className="flex flex-col w-full h-full min-h-[480px]">
      <div className="mb-4">
        <h2 className="text-xl font-bold text-neutral-900">Teste do Agente</h2>
        <p className="text-neutral-500 text-sm mt-1">Converse com o assistente para validar o comportamento.</p>
      </div>

      <div
        ref={chatRef}
        className="flex-1 overflow-y-auto bg-neutral-50 p-4 rounded-2xl border border-neutral-200"
      >
        {historico.length === 0 && (
          <p className="text-neutral-400 text-center mt-8">Nenhuma mensagem ainda. Envie a primeira para começar.</p>
        )}
        {historico.map((msg, i) => (
          <div
            key={i}
            className={`mb-3 flex ${
              msg.autor === "user" ? "justify-end" : "justify-start"
            }`}
          >
            <div
              className={`px-4 py-2.5 rounded-2xl max-w-[75%] text-sm leading-relaxed whitespace-pre-wrap break-words shadow-sm ${
                msg.autor === "user"
                  ? "bg-neutral-900 text-white rounded-br-md"
                  : "bg-white text-neutral-800 border border-neutral-200 rounded-bl-md"
              }`}
            >
              {msg.texto}
            </div>
          </div>
        ))}
        {erro && <div className="text-neutral-500 text-xs mt-2 text-center">Detalhe técnico: {erro}</div>}
      </div>

      <div className="mt-4 flex gap-2">
        <input
          value={mensagem}
          onChange={(e) => setMensagem(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && enviarMensagem()}
          className="flex-1 border-2 border-neutral-200 rounded-xl px-4 py-3 text-neutral-900 placeholder-neutral-400 focus:border-neutral-900 focus:outline-none transition-all duration-300"
          placeholder="Digite sua mensagem..."
        />
        <button
          onClick={enviarMensagem}
          disabled={!mensagem.trim()}
          className="bg-neutral-900 text-white px-6 rounded-xl font-semibold hover:bg-neutral-700 focus:outline-none focus:ring-4 focus:ring-neutral-900/20 transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Enviar
        </button>
      </div>
    </div>
  );
}
