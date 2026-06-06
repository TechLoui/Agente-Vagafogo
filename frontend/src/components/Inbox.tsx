import { useEffect, useRef, useState } from "react";
import { FaRobot, FaUser, FaArrowLeft, FaPaperPlane } from "react-icons/fa";

type Conversa = {
  id: string;
  jid: string;
  name?: string;
  lastMessage?: string;
  lastMessageAt?: number;
  lastFrom?: string;
  status?: "bot" | "human";
  unread?: number;
};

type Mensagem = {
  id: string;
  from: "client" | "bot" | "agent";
  text: string;
  ts: number;
};

const apiUrl = import.meta.env.VITE_API_URL || "http://localhost:8080";

const numero = (jid: string) => (jid || "").split("@")[0].split(":")[0];
const nomeConversa = (c: Conversa) => c.name || numero(c.jid) || "—";

const hora = (ts?: number) => {
  if (!ts) return "";
  const d = new Date(ts);
  return d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
};

export default function Inbox() {
  const [conversas, setConversas] = useState<Conversa[]>([]);
  const [selJid, setSelJid] = useState<string | null>(null);
  const [mensagens, setMensagens] = useState<Mensagem[]>([]);
  const [texto, setTexto] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState("");
  const threadRef = useRef<HTMLDivElement>(null);

  const selecionada = conversas.find((c) => c.jid === selJid) || null;

  // Lista de conversas (polling)
  const carregarConversas = async () => {
    try {
      const r = await fetch(`${apiUrl}/api/conversas`);
      const data = await r.json();
      setConversas(Array.isArray(data.conversas) ? data.conversas : []);
    } catch {
      /* mantém a lista anterior */
    }
  };

  // Mensagens da conversa aberta (polling)
  const carregarMensagens = async (jid: string) => {
    try {
      const r = await fetch(`${apiUrl}/api/conversas/${encodeURIComponent(jid)}/mensagens`);
      const data = await r.json();
      setMensagens(Array.isArray(data.mensagens) ? data.mensagens : []);
    } catch {
      /* ignora */
    }
  };

  useEffect(() => {
    carregarConversas();
    const i = setInterval(carregarConversas, 3000);
    return () => clearInterval(i);
  }, []);

  useEffect(() => {
    if (!selJid) return;
    carregarMensagens(selJid);
    // marca como lida ao abrir
    fetch(`${apiUrl}/api/conversas/${encodeURIComponent(selJid)}/lida`, { method: "POST" }).catch(() => {});
    const i = setInterval(() => carregarMensagens(selJid), 2500);
    return () => clearInterval(i);
    // eslint-disable-next-line
  }, [selJid]);

  useEffect(() => {
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [mensagens]);

  const mudarStatus = async (status: "bot" | "human") => {
    if (!selJid) return;
    setErro("");
    try {
      await fetch(`${apiUrl}/api/conversas/${encodeURIComponent(selJid)}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      await carregarConversas();
    } catch {
      setErro("Não foi possível alterar o status.");
    }
  };

  const enviar = async () => {
    const t = texto.trim();
    if (!t || !selJid) return;
    setEnviando(true);
    setErro("");
    try {
      const r = await fetch(`${apiUrl}/api/conversas/${encodeURIComponent(selJid)}/enviar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: t }),
      });
      if (!r.ok) {
        const d = await r.text();
        throw new Error(d);
      }
      setTexto("");
      await carregarMensagens(selJid);
      await carregarConversas();
    } catch (e: any) {
      setErro("Falha ao enviar. O WhatsApp está conectado?");
      console.error(e);
    } finally {
      setEnviando(false);
    }
  };

  return (
    <div className="flex w-full h-[640px] -m-1 rounded-2xl overflow-hidden border border-neutral-200">
      {/* Lista de conversas */}
      <aside
        className={`${selJid ? "hidden md:flex" : "flex"} flex-col w-full md:w-80 border-r border-neutral-200 bg-neutral-50`}
      >
        <div className="px-4 py-3 border-b border-neutral-200">
          <h3 className="font-bold text-neutral-900">Conversas</h3>
          <p className="text-xs text-neutral-500">{conversas.length} no total</p>
        </div>
        <div className="flex-1 overflow-y-auto">
          {conversas.length === 0 && (
            <p className="text-neutral-400 text-sm text-center mt-8 px-4">Nenhuma conversa ainda.</p>
          )}
          {conversas.map((c) => {
            const ativo = c.jid === selJid;
            const humano = c.status === "human";
            return (
              <button
                key={c.id}
                onClick={() => setSelJid(c.jid)}
                className={`w-full text-left px-4 py-3 border-b border-neutral-100 transition-colors ${
                  ativo ? "bg-white" : "hover:bg-white"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-neutral-900 truncate">{nomeConversa(c)}</span>
                  <span className="text-[10px] text-neutral-400 shrink-0">{hora(c.lastMessageAt)}</span>
                </div>
                <div className="flex items-center justify-between gap-2 mt-0.5">
                  <span className="text-sm text-neutral-500 truncate">{c.lastMessage || ""}</span>
                  {c.unread ? (
                    <span className="shrink-0 min-w-5 h-5 px-1.5 rounded-full bg-neutral-900 text-white text-[11px] font-semibold flex items-center justify-center">
                      {c.unread}
                    </span>
                  ) : null}
                </div>
                <span
                  className={`inline-flex items-center gap-1 mt-1.5 text-[11px] font-medium px-2 py-0.5 rounded-full ${
                    humano ? "bg-neutral-900 text-white" : "bg-neutral-200 text-neutral-700"
                  }`}
                >
                  {humano ? <FaUser size={9} /> : <FaRobot size={9} />}
                  {humano ? "Humano" : "Bot"}
                </span>
              </button>
            );
          })}
        </div>
      </aside>

      {/* Thread */}
      <section className={`${selJid ? "flex" : "hidden md:flex"} flex-col flex-1 bg-white min-w-0`}>
        {!selecionada ? (
          <div className="flex-1 flex items-center justify-center text-neutral-400">
            Selecione uma conversa
          </div>
        ) : (
          <>
            {/* Header */}
            <div className="flex items-center gap-3 px-4 py-3 border-b border-neutral-200">
              <button className="md:hidden text-neutral-500" onClick={() => setSelJid(null)} aria-label="Voltar">
                <FaArrowLeft />
              </button>
              <div className="flex-1 min-w-0">
                <div className="font-bold text-neutral-900 truncate">{nomeConversa(selecionada)}</div>
                <div className="text-xs text-neutral-500">{numero(selecionada.jid)}</div>
              </div>
              {selecionada.status === "human" ? (
                <button
                  onClick={() => mudarStatus("bot")}
                  className="text-sm px-3 py-1.5 rounded-lg border-2 border-neutral-900 text-neutral-900 font-semibold hover:bg-neutral-900 hover:text-white transition-colors"
                >
                  Devolver ao bot
                </button>
              ) : (
                <button
                  onClick={() => mudarStatus("human")}
                  className="text-sm px-3 py-1.5 rounded-lg bg-neutral-900 text-white font-semibold hover:bg-neutral-700 transition-colors"
                >
                  Assumir
                </button>
              )}
            </div>

            {/* Mensagens */}
            <div ref={threadRef} className="flex-1 overflow-y-auto p-4 bg-neutral-50 space-y-2">
              {mensagens.map((m) => {
                const meu = m.from === "bot" || m.from === "agent";
                return (
                  <div key={m.id} className={`flex ${meu ? "justify-end" : "justify-start"}`}>
                    <div
                      className={`max-w-[78%] px-3.5 py-2 rounded-2xl text-sm leading-relaxed whitespace-pre-wrap break-words shadow-sm ${
                        m.from === "client"
                          ? "bg-white text-neutral-800 border border-neutral-200 rounded-bl-md"
                          : m.from === "agent"
                          ? "bg-neutral-900 text-white rounded-br-md"
                          : "bg-neutral-200 text-neutral-800 rounded-br-md"
                      }`}
                    >
                      {m.from === "bot" && (
                        <span className="block text-[10px] font-semibold opacity-60 mb-0.5">🤖 Bot</span>
                      )}
                      {m.from === "agent" && (
                        <span className="block text-[10px] font-semibold opacity-70 mb-0.5">Atendente</span>
                      )}
                      {m.text}
                      <span className="block text-[10px] opacity-50 mt-1 text-right">{hora(m.ts)}</span>
                    </div>
                  </div>
                );
              })}
              {mensagens.length === 0 && (
                <p className="text-neutral-400 text-sm text-center mt-8">Sem mensagens.</p>
              )}
            </div>

            {/* Input */}
            <div className="p-3 border-t border-neutral-200">
              {erro && <div className="text-xs text-neutral-500 mb-2">{erro}</div>}
              <div className="flex gap-2">
                <input
                  value={texto}
                  onChange={(e) => setTexto(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && enviar()}
                  placeholder="Responder como atendente..."
                  className="flex-1 border-2 border-neutral-200 rounded-xl px-4 py-2.5 text-neutral-900 placeholder-neutral-400 focus:border-neutral-900 focus:outline-none transition-colors"
                />
                <button
                  onClick={enviar}
                  disabled={enviando || !texto.trim()}
                  className="px-5 rounded-xl bg-neutral-900 text-white font-semibold hover:bg-neutral-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                >
                  <FaPaperPlane size={14} />
                </button>
              </div>
              <p className="text-[11px] text-neutral-400 mt-1.5">
                Ao enviar, você assume a conversa (o bot para de responder este contato).
              </p>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
