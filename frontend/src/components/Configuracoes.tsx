import { useEffect, useState } from "react";
import { authedFetch } from "../api";

const apiUrl = import.meta.env.VITE_API_URL || "http://localhost:8080";

function Campo({
  label, hint, value, onChange, step = 0.5, min = 0,
}: { label: string; hint?: string; value: number; onChange: (v: number) => void; step?: number; min?: number }) {
  return (
    <div>
      <label className="block text-sm font-semibold text-neutral-800">{label}</label>
      {hint && <p className="text-xs text-neutral-500 mb-1">{hint}</p>}
      <input
        type="number"
        min={min}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-40 border-2 border-neutral-200 rounded-xl px-3 py-2 text-neutral-900 focus:border-neutral-900 focus:outline-none transition-colors"
      />
    </div>
  );
}

export default function Configuracoes() {
  const [typingEnabled, setTypingEnabled] = useState(true);
  const [replyDelaySec, setReplyDelaySec] = useState(12);
  const [typingMinSec, setTypingMinSec] = useState(1.5);
  const [typingMaxSec, setTypingMaxSec] = useState(9);
  const [msPerChar, setMsPerChar] = useState(45);
  const [msg, setMsg] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    authedFetch(`${apiUrl}/api/config`)
      .then((r) => r.json())
      .then((c) => {
        setTypingEnabled(c.typingEnabled !== false);
        setReplyDelaySec((c.replyDelayMs || 12000) / 1000);
        setTypingMinSec((c.typingMinMs ?? 1500) / 1000);
        setTypingMaxSec((c.typingMaxMs ?? 9000) / 1000);
        setMsPerChar(c.typingMsPerChar ?? 45);
      })
      .catch(() => setMsg("Não foi possível carregar as configurações."));
  }, []);

  const salvar = async () => {
    setSaving(true);
    setMsg("");
    try {
      const body = {
        typingEnabled,
        replyDelayMs: Math.round(replyDelaySec * 1000),
        typingMinMs: Math.round(typingMinSec * 1000),
        typingMaxMs: Math.round(typingMaxSec * 1000),
        typingMsPerChar: Math.round(msPerChar),
      };
      const r = await authedFetch(`${apiUrl}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      setMsg(r.ok ? "Salvo! (aplica em até ~1 minuto)" : "Erro ao salvar.");
    } catch {
      setMsg("Erro ao salvar.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full max-w-xl mx-auto">
      <div className="mb-6">
        <h2 className="text-xl font-bold text-neutral-900">Tempo de resposta do bot</h2>
        <p className="text-neutral-500 text-sm mt-1">
          Agrupe mensagens consecutivas e deixe as respostas mais naturais com o efeito de "digitando…".
        </p>
      </div>

      <div className="space-y-5">
        <label className="flex items-center gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={typingEnabled}
            onChange={(e) => setTypingEnabled(e.target.checked)}
            className="w-5 h-5 accent-neutral-900"
          />
          <span className="text-sm font-semibold text-neutral-800">
            Simular "digitando…" antes de responder
          </span>
        </label>

        <Campo
          label="Tempo para agrupar mensagens (segundos)"
          hint="A contagem reinicia a cada nova mensagem. Padrão recomendado: 12 segundos."
          value={replyDelaySec}
          onChange={setReplyDelaySec}
          min={1}
        />

        <div className="grid grid-cols-2 gap-4">
          <Campo
            label="Digitação mínima (s)"
            hint="Respostas curtas."
            value={typingMinSec}
            onChange={setTypingMinSec}
          />
          <Campo
            label="Digitação máxima (s)"
            hint="Respostas longas."
            value={typingMaxSec}
            onChange={setTypingMaxSec}
          />
        </div>

        <Campo
          label="Velocidade (ms por caractere)"
          hint="Quanto maior, mais devagar 'digita'. Padrão 45."
          value={msPerChar}
          onChange={setMsPerChar}
          step={5}
        />

        <div className="flex items-center gap-4 pt-2">
          <button
            onClick={salvar}
            disabled={saving}
            className="inline-flex items-center gap-2 bg-neutral-900 text-white px-6 py-3 rounded-xl font-semibold hover:bg-neutral-700 focus:outline-none focus:ring-4 focus:ring-neutral-900/20 transition-all duration-300 disabled:opacity-50"
          >
            {saving && <span className="atom-spinner w-4 h-4 inline-block"></span>}
            {saving ? "Salvando..." : "Salvar"}
          </button>
          {msg && <span className="text-sm font-medium text-neutral-700">{msg}</span>}
        </div>
      </div>
    </div>
  );
}
