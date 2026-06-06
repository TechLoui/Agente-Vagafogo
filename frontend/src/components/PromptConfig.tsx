import { useState, useEffect } from "react";
import { authedFetch } from "../api";

export default function PromptConfig() {
  const [prompt, setPrompt] = useState("");
  const [novoPrompt, setNovoPrompt] = useState("");
  const [msg, setMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const apiUrl = import.meta.env.VITE_API_URL || "http://localhost:8080";

  const decodeEscapes = (s: string) =>
    s
      .replace(/\\r\\n/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "")
      .replace(/\r\n/g, "\n");

  // Carregar prompt atual
  useEffect(() => {
    authedFetch(`${apiUrl}/api/prompt`)
      .then(res => res.json())
      .then(data => {
        const p = decodeEscapes(data.prompt || "");
        setPrompt(p);
        setNovoPrompt(p);
      })
      .catch(() => setMsg("Não foi possível carregar o prompt atual."));
  }, []);

  // Salvar novo prompt
  const salvar = async () => {
    setMsg("");
    setSaving(true);
    try {
      const resp = await authedFetch(`${apiUrl}/api/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: novoPrompt })
      });
      if (resp.ok) {
        setPrompt(novoPrompt);
        setMsg("Prompt salvo com sucesso.");
      } else {
        setMsg("Erro ao salvar prompt.");
      }
    } catch {
      setMsg("Erro ao salvar prompt.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full max-w-2xl mx-auto">
      <div className="mb-6">
        <h2 className="text-xl font-bold text-neutral-900">Prompt do Assistente</h2>
        <p className="text-neutral-500 text-sm mt-1">
          Edite abaixo o comportamento e a personalidade do assistente.
        </p>
      </div>

      <label className="block mb-2 text-sm font-semibold text-neutral-700">
        Prompt
      </label>
      <textarea
        className="w-full border-2 border-neutral-200 rounded-xl p-4 mb-4 h-48 text-neutral-900 placeholder-neutral-400 focus:border-neutral-900 focus:outline-none transition-all duration-300 resize-y font-mono text-sm leading-relaxed"
        value={novoPrompt}
        placeholder="Descreva como o assistente deve se comportar..."
        onChange={e => setNovoPrompt(e.target.value)}
      />

      <div className="flex items-center gap-4">
        <button
          className="inline-flex items-center justify-center gap-2 bg-neutral-900 text-white px-6 py-3 rounded-xl font-semibold hover:bg-neutral-700 focus:outline-none focus:ring-4 focus:ring-neutral-900/20 transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed"
          onClick={salvar}
          disabled={!novoPrompt.trim() || saving}
        >
          {saving && <span className="atom-spinner w-4 h-4 inline-block"></span>}
          {saving ? "Salvando..." : "Salvar"}
        </button>
        {msg && <span className="text-sm font-medium text-neutral-700">{msg}</span>}
      </div>

      <div className="mt-8">
        <p className="text-sm font-semibold text-neutral-700 mb-2">Prompt atual</p>
        <pre className="font-mono text-sm whitespace-pre-wrap p-4 bg-neutral-50 rounded-xl border border-neutral-200 text-neutral-700 max-h-64 overflow-auto">
{prompt || "—"}
        </pre>
      </div>
    </div>
  );
}
