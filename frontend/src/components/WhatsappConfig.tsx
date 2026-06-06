import { useEffect, useState } from "react";
import { FaCheckCircle, FaQrcode, FaPlug, FaUnlink } from "react-icons/fa";
import { authedFetch } from "../api";

type Status = "loading" | "connected" | "disconnected" | "connecting";

export default function WhatsappConfig() {
  const [status, setStatus] = useState<Status>("loading");
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [showQr, setShowQr] = useState(false);

  const botApiUrl = import.meta.env.VITE_BOT_API_URL || "http://localhost:8081";

  // Checa status do WhatsApp
  const checkStatus = async () => {
    setStatus("loading");
    setQrCode(null);
    try {
      const resp = await authedFetch(`${botApiUrl}/api/whatsapp/status`);
      const data = await resp.json();
      setStatus(data.connected ? "connected" : "disconnected");
    } catch {
      setStatus("disconnected");
    }
  };

  useEffect(() => {
    checkStatus();
    // Polling para atualizar status (mais frequente quando conectando)
    const interval = setInterval(checkStatus, status === "connecting" ? 3000 : 8000);
    return () => clearInterval(interval);
    // eslint-disable-next-line
  }, []);

  // Buscar QR code e exibir modal
  const connectWhatsapp = async () => {
    setShowQr(true);
    setStatus("connecting");
    setMsg("");

    // Polling para buscar QR code
    const fetchQrCode = async () => {
      try {
        const resp = await authedFetch(`${botApiUrl}/api/whatsapp/qrcode`);
        if (!resp.ok) return false;
        const data = await resp.json();
        if (data?.qrCode) {
          setQrCode(data.qrCode);
          return true;
        }
        return false;
      } catch {
        return false;
      }
    };

    // Tenta buscar QR code imediatamente
    const success = await fetchQrCode();
    if (!success) {
      setMsg("Gerando QR Code, aguarde...");

      // Polling a cada 2 segundos por ate 30 segundos
      let attempts = 0;
      const maxAttempts = 15;

      const interval = setInterval(async () => {
        attempts++;
        const ok = await fetchQrCode();

        if (ok) {
          clearInterval(interval);
          setMsg("");
        } else if (attempts >= maxAttempts) {
          clearInterval(interval);
          setMsg("Tempo esgotado: o QR Code não foi gerado. Tente novamente.");
          setQrCode(null);
        }
      }, 2000);
    }
  };

  // Desconectar WhatsApp
  const disconnect = async () => {
    setMsg("");
    setStatus("loading");
    const resp = await authedFetch(`${botApiUrl}/api/whatsapp/logout`, { method: "POST" });
    if (resp.ok) {
      setMsg("Desconectado com sucesso.");
      setStatus("disconnected");
      setQrCode(null);
      setShowQr(false);
    } else {
      setMsg("Erro ao desconectar.");
    }
  };

  const statusLabel =
    status === "connected" ? "Conectado"
    : status === "connecting" ? "Aguardando conexão..."
    : status === "loading" ? "Verificando..."
    : "Desconectado";

  return (
    <div className="w-full max-w-md mx-auto flex flex-col items-center gap-6">
      <div className="text-center">
        <h2 className="text-xl font-bold text-neutral-900">Integração WhatsApp</h2>
        <p className="text-neutral-500 text-sm mt-1">
          Conecte um número escaneando o QR Code.
        </p>
      </div>

      {/* Cartão de status */}
      <div className="w-full flex items-center justify-between gap-3 px-5 py-4 rounded-2xl border border-neutral-200 bg-neutral-50">
        <div className="flex items-center gap-3">
          {status === "connected" && <FaCheckCircle className="text-neutral-900 text-lg" />}
          {status === "connecting" && <FaQrcode className="text-neutral-500 text-lg animate-pulse" />}
          {(status === "disconnected" || status === "loading") && <FaUnlink className="text-neutral-400 text-lg" />}
          <span className="font-semibold text-neutral-900">{statusLabel}</span>
        </div>
        <span
          className={`w-2.5 h-2.5 rounded-full ${
            status === "connected"
              ? "bg-neutral-900"
              : status === "connecting"
              ? "bg-neutral-400 animate-pulse"
              : "bg-neutral-300"
          }`}
        />
      </div>

      {status === "connected" && (
        <button
          className="inline-flex items-center gap-2 px-5 py-3 rounded-xl border-2 border-neutral-900 text-neutral-900 font-semibold hover:bg-neutral-900 hover:text-white transition-all duration-300"
          onClick={disconnect}
        >
          <FaUnlink /> Desconectar WhatsApp
        </button>
      )}

      {(status === "disconnected" || status === "loading") && (
        <button
          className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-neutral-900 text-white font-semibold hover:bg-neutral-700 focus:outline-none focus:ring-4 focus:ring-neutral-900/20 transition-all duration-300"
          onClick={connectWhatsapp}
        >
          <FaPlug /> Conectar WhatsApp
        </button>
      )}

      {/* QR Code modal/box */}
      {showQr && qrCode && (
        <div className="fixed inset-0 flex items-center justify-center bg-black/50 backdrop-blur-sm z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl p-6 flex flex-col items-center gap-3 relative max-w-sm w-full border border-neutral-200">
            <button
              className="absolute top-3 right-4 text-2xl leading-none text-neutral-400 hover:text-neutral-900 transition-colors"
              onClick={() => setShowQr(false)}
              aria-label="Fechar"
            >
              ×
            </button>
            <FaQrcode className="text-3xl text-neutral-900 mb-1" />
            <p className="mb-2 text-center text-neutral-900 font-semibold">
              Escaneie o QR Code com o WhatsApp para conectar
            </p>
            <img
              src={qrCode}
              alt="QR Code do WhatsApp"
              className="my-2 border border-neutral-200 rounded-xl shadow-sm w-56 h-56 object-contain bg-white p-2"
            />
            <span className="text-sm text-neutral-500 text-center">
              Abra o WhatsApp &gt; Menu &gt; Aparelhos conectados &gt; Conectar um aparelho
            </span>
          </div>
        </div>
      )}

      {msg && <div className="text-neutral-700 font-medium text-center text-sm">{msg}</div>}
    </div>
  );
}
