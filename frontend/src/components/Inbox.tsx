import { useEffect, useRef, useState } from "react";
import { FaRobot, FaUser, FaArrowLeft, FaPaperPlane, FaBolt, FaTrash, FaPlus } from "react-icons/fa";
import { authedFetch } from "../api";

type Conversa = {
  id: string;
  jid: string;
  name?: string;
  phone?: string;
  photo?: string | null;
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
  mediaType?: string;
  audioId?: string;
};

type Rapida = { id: string; titulo?: string; texto: string };

const apiUrl = import.meta.env.VITE_API_URL || "http://localhost:8080";

const soWhatsapp = (jid: string) => (jid || "").endsWith("@s.whatsapp.net");
// Numero real: usa o telefone capturado; para contatos @lid (sem telefone) nao mostra o id interno.
const numeroDe = (c: Conversa) => c.phone || (soWhatsapp(c.jid) ? (c.jid || "").split("@")[0].split(":")[0] : "");
const nomeConversa = (c: Conversa) => c.name || numeroDe(c) || "Contato";
const hora = (ts?: number) => (ts ? new Date(ts).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : "");

function Avatar({ name, photo, size = 40 }: { name: string; photo?: string | null; size?: number }) {
  const [ok, setOk] = useState(true);
  const inicial = (name || "?").trim().charAt(0).toUpperCase();
  if (photo && ok) {
    return (
      <img
        src={photo}
        onError={() => setOk(false)}
        alt=""
        className="rounded-full object-cover shrink-0 bg-neutral-200"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <div
      className="rounded-full bg-neutral-200 text-neutral-600 font-semibold flex items-center justify-center shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.42 }}
    >
      {inicial}
    </div>
  );
}

function AudioBubble({ jid, audioId }: { jid: string; audioId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [erro, setErro] = useState(false);
  useEffect(() => {
    let alive = true;
    let obj: string | null = null;
    (async () => {
      try {
        const r = await authedFetch(`${apiUrl}/api/conversas/${encodeURIComponent(jid)}/audio/${encodeURIComponent(audioId)}`);
        if (!r.ok) {
          if (alive) setErro(true);
          return;
        }
        const blob = await r.blob();
        obj = URL.createObjectURL(blob);
        if (alive) setUrl(obj);
        else URL.revokeObjectURL(obj);
      } catch {
        if (alive) setErro(true);
      }
    })();
    return () => {
      alive = false;
      if (obj) URL.revokeObjectURL(obj);
    };
  }, [jid, audioId]);
  if (erro) return <span className="text-xs opacity-70">🎤 áudio indisponível</span>;
  if (!url) return <span className="text-xs opacity-70">🎤 carregando…</span>;
  return <audio controls src={url} className="max-w-full mt-1" />;
}

export default function Inbox() {
  const [conversas, setConversas] = useState<Conversa[]>([]);
  const [selJid, setSelJid] = useState<string | null>(null);
  const [mensagens, setMensagens] = useState<Mensagem[]>([]);
  const [texto, setTexto] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState("");
  const [busca, setBusca] = useState("");

  const [rapidas, setRapidas] = useState<Rapida[]>([]);
  const [showRapidas, setShowRapidas] = useState(false);
  const [novoTitulo, setNovoTitulo] = useState("");
  const [novoTexto, setNovoTexto] = useState("");

  const threadRef = useRef<HTMLDivElement>(null);
  const lastTsRef = useRef(0); // cursor da ultima mensagem carregada (para buscar so as novas)
  const selecionada = conversas.find((c) => c.jid === selJid) || null;
  const podeEnviar = selecionada?.status === "human";

  const q = busca.trim().toLowerCase();
  const lista = q
    ? conversas.filter(
        (c) =>
          nomeConversa(c).toLowerCase().includes(q) ||
          numeroDe(c).includes(q) ||
          (c.lastMessage || "").toLowerCase().includes(q)
      )
    : conversas;

  const carregarConversas = async () => {
    try {
      const r = await authedFetch(`${apiUrl}/api/conversas`);
      const data = await r.json();
      setConversas(Array.isArray(data.conversas) ? data.conversas : []);
    } catch {
      /* mantém anterior */
    }
  };

  // reset=true: carga inicial (substitui). reset=false: busca so as novas (incremental).
  const carregarMensagens = async (jid: string, reset = false) => {
    try {
      const after = reset ? 0 : lastTsRef.current;
      const r = await authedFetch(`${apiUrl}/api/conversas/${encodeURIComponent(jid)}/mensagens?after=${after}`);
      const data = await r.json();
      const novas: Mensagem[] = Array.isArray(data.mensagens) ? data.mensagens : [];
      if (novas.length) {
        lastTsRef.current = novas.reduce((m, x) => Math.max(m, x.ts || 0), lastTsRef.current);
      }
      setMensagens((prev) => {
        const base = reset ? [] : prev;
        if (!novas.length) return base;
        const ids = new Set(base.map((m) => m.id));
        return [...base, ...novas.filter((m) => !ids.has(m.id))];
      });
    } catch {
      /* ignora */
    }
  };

  const carregarRapidas = async () => {
    try {
      const r = await authedFetch(`${apiUrl}/api/mensagens-rapidas`);
      const data = await r.json();
      setRapidas(Array.isArray(data.itens) ? data.itens : []);
    } catch {
      /* ignora */
    }
  };

  useEffect(() => {
    carregarConversas();
    carregarRapidas();
    const i = setInterval(carregarConversas, 3000);
    return () => clearInterval(i);
  }, []);

  useEffect(() => {
    if (!selJid) return;
    lastTsRef.current = 0; // troca de conversa -> recomeca o cursor
    setMensagens([]);
    carregarMensagens(selJid, true);
    authedFetch(`${apiUrl}/api/conversas/${encodeURIComponent(selJid)}/lida`, { method: "POST" }).catch(() => {});
    const i = setInterval(() => carregarMensagens(selJid, false), 3000);
    return () => clearInterval(i);
    // eslint-disable-next-line
  }, [selJid]);

  useEffect(() => {
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [mensagens]);

  const mudarStatus = async (status: "bot" | "human") => {
    if (!selJid) return;
    try {
      await authedFetch(`${apiUrl}/api/conversas/${encodeURIComponent(selJid)}/status`, {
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
    if (!t || !selJid || !podeEnviar) return;
    setEnviando(true);
    setErro("");
    try {
      const r = await authedFetch(`${apiUrl}/api/conversas/${encodeURIComponent(selJid)}/enviar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: t }),
      });
      if (!r.ok) throw new Error(await r.text());
      setTexto("");
      await carregarMensagens(selJid);
      await carregarConversas();
    } catch (e) {
      setErro("Falha ao enviar. O WhatsApp está conectado?");
      console.error(e);
    } finally {
      setEnviando(false);
    }
  };

  const inserirRapida = (r: Rapida) => {
    setTexto((prev) => (prev.trim() ? `${prev.trim()} ${r.texto}` : r.texto));
    setShowRapidas(false);
  };

  const salvarRapida = async () => {
    const tx = novoTexto.trim();
    if (!tx) return;
    try {
      await authedFetch(`${apiUrl}/api/mensagens-rapidas`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ titulo: novoTitulo.trim(), texto: tx }),
      });
      setNovoTitulo("");
      setNovoTexto("");
      await carregarRapidas();
    } catch {
      /* ignora */
    }
  };

  const deletarRapida = async (id: string) => {
    try {
      await authedFetch(`${apiUrl}/api/mensagens-rapidas/${id}`, { method: "DELETE" });
      await carregarRapidas();
    } catch {
      /* ignora */
    }
  };

  return (
    <div className="flex w-full h-[640px] -m-1 rounded-2xl overflow-hidden border border-neutral-200">
      {/* Lista */}
      <aside className={`${selJid ? "hidden md:flex" : "flex"} flex-col w-full md:w-80 border-r border-neutral-200 bg-neutral-50`}>
        <div className="px-3 py-3 border-b border-neutral-200 space-y-2">
          <h3 className="font-bold text-neutral-900 px-1">Conversas</h3>
          <input
            value={busca}
            onChange={(e) => setBusca(e.target.value)}
            placeholder="Pesquisar nome, número ou mensagem..."
            className="w-full text-sm border border-neutral-200 rounded-lg px-3 py-2 focus:border-neutral-900 focus:outline-none transition-colors"
          />
        </div>
        <div className="flex-1 overflow-y-auto">
          {lista.length === 0 && (
            <p className="text-neutral-400 text-sm text-center mt-8 px-4">
              {q ? "Nenhuma conversa encontrada." : "Nenhuma conversa ainda."}
            </p>
          )}
          {lista.map((c) => {
            const ativo = c.jid === selJid;
            const humano = c.status === "human";
            return (
              <button
                key={c.id}
                onClick={() => setSelJid(c.jid)}
                className={`w-full text-left px-3 py-3 border-b border-neutral-100 transition-colors flex gap-3 border-l-4 ${
                  ativo ? "bg-neutral-100 border-l-neutral-900" : "border-l-transparent hover:bg-white"
                }`}
              >
                <Avatar name={nomeConversa(c)} photo={c.photo} />
                <div className="flex-1 min-w-0">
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
                  <span className={`inline-flex items-center gap-1 mt-1.5 text-[11px] font-medium px-2 py-0.5 rounded-full ${humano ? "bg-neutral-900 text-white" : "bg-neutral-200 text-neutral-700"}`}>
                    {humano ? <FaUser size={9} /> : <FaRobot size={9} />}
                    {humano ? "Humano" : "Bot"}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      {/* Thread */}
      <section className={`${selJid ? "flex" : "hidden md:flex"} flex-col flex-1 bg-white min-w-0`}>
        {!selecionada ? (
          <div className="flex-1 flex items-center justify-center text-neutral-400">Selecione uma conversa</div>
        ) : (
          <>
            <div className="flex items-center gap-3 px-4 py-3 border-b border-neutral-200">
              <button className="md:hidden text-neutral-500" onClick={() => setSelJid(null)} aria-label="Voltar">
                <FaArrowLeft />
              </button>
              <Avatar name={nomeConversa(selecionada)} photo={selecionada.photo} size={38} />
              <div className="flex-1 min-w-0">
                <div className="font-bold text-neutral-900 truncate">{nomeConversa(selecionada)}</div>
                <div className="text-xs text-neutral-500">{numeroDe(selecionada)}</div>
              </div>
              {selecionada.status === "human" ? (
                <button onClick={() => mudarStatus("bot")} className="text-sm px-3 py-1.5 rounded-lg border-2 border-neutral-900 text-neutral-900 font-semibold hover:bg-neutral-900 hover:text-white transition-colors">
                  Devolver ao bot
                </button>
              ) : (
                <button onClick={() => mudarStatus("human")} className="text-sm px-3 py-1.5 rounded-lg bg-neutral-900 text-white font-semibold hover:bg-neutral-700 transition-colors">
                  Assumir
                </button>
              )}
            </div>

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
                      {m.from === "bot" && <span className="block text-[10px] font-semibold opacity-60 mb-0.5">🤖 Bot</span>}
                      {m.from === "agent" && <span className="block text-[10px] font-semibold opacity-70 mb-0.5">Atendente</span>}
                      {m.mediaType === "audio" && m.audioId ? (
                        <AudioBubble jid={selecionada.jid} audioId={m.audioId} />
                      ) : (
                        m.text
                      )}
                      <span className="block text-[10px] opacity-50 mt-1 text-right">{hora(m.ts)}</span>
                    </div>
                  </div>
                );
              })}
              {mensagens.length === 0 && <p className="text-neutral-400 text-sm text-center mt-8">Sem mensagens.</p>}
            </div>

            <div className="p-3 border-t border-neutral-200 relative">
              {/* Popover de mensagens rápidas */}
              {showRapidas && podeEnviar && (
                <div className="absolute bottom-full left-3 right-3 mb-2 bg-white border border-neutral-200 rounded-xl shadow-2xl p-3 max-h-72 overflow-y-auto z-10">
                  <p className="text-xs font-semibold text-neutral-700 mb-2">Mensagens rápidas</p>
                  {rapidas.length === 0 && <p className="text-xs text-neutral-400 mb-2">Nenhuma cadastrada ainda.</p>}
                  <div className="space-y-1 mb-3">
                    {rapidas.map((r) => (
                      <div key={r.id} className="flex items-center gap-2 group">
                        <button onClick={() => inserirRapida(r)} className="flex-1 text-left px-2 py-1.5 rounded-lg hover:bg-neutral-100 transition-colors">
                          {r.titulo && <span className="block text-xs font-semibold text-neutral-900">{r.titulo}</span>}
                          <span className="block text-xs text-neutral-500 truncate">{r.texto}</span>
                        </button>
                        <button onClick={() => deletarRapida(r.id)} className="text-neutral-300 hover:text-neutral-700 px-1" aria-label="Excluir">
                          <FaTrash size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="border-t border-neutral-100 pt-2 space-y-2">
                    <input value={novoTitulo} onChange={(e) => setNovoTitulo(e.target.value)} placeholder="Título (opcional)" className="w-full text-xs border border-neutral-200 rounded-lg px-2 py-1.5 focus:border-neutral-900 focus:outline-none" />
                    <textarea value={novoTexto} onChange={(e) => setNovoTexto(e.target.value)} placeholder="Texto da mensagem rápida" className="w-full text-xs border border-neutral-200 rounded-lg px-2 py-1.5 h-14 resize-none focus:border-neutral-900 focus:outline-none" />
                    <button onClick={salvarRapida} disabled={!novoTexto.trim()} className="w-full text-xs bg-neutral-900 text-white rounded-lg py-1.5 font-semibold hover:bg-neutral-700 disabled:opacity-50 flex items-center justify-center gap-1">
                      <FaPlus size={10} /> Salvar mensagem rápida
                    </button>
                  </div>
                </div>
              )}

              {erro && <div className="text-xs text-neutral-500 mb-2">{erro}</div>}

              {!podeEnviar ? (
                <div className="flex items-center justify-between gap-3 bg-neutral-50 border border-neutral-200 rounded-xl px-4 py-3">
                  <span className="text-sm text-neutral-600">
                    O bot está atendendo. <strong className="text-neutral-900">Assuma</strong> para responder pelo site.
                  </span>
                  <button
                    onClick={() => mudarStatus("human")}
                    className="text-sm px-4 py-2 rounded-lg bg-neutral-900 text-white font-semibold hover:bg-neutral-700 transition-colors shrink-0"
                  >
                    Assumir
                  </button>
                </div>
              ) : (
                <>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setShowRapidas((v) => !v)}
                      className={`px-3 rounded-xl border-2 transition-colors ${showRapidas ? "border-neutral-900 bg-neutral-900 text-white" : "border-neutral-200 text-neutral-600 hover:border-neutral-900"}`}
                      title="Mensagens rápidas"
                    >
                      <FaBolt size={14} />
                    </button>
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
                    Você assumiu esta conversa. Use <strong>Devolver ao bot</strong> (no topo) para voltar ao automático.
                  </p>
                </>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
