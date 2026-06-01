import { useState } from "react";
import { FaEye, FaEyeSlash } from "react-icons/fa";

type Props = { onLogin: (token: string) => void };

export default function Login({ onLogin }: Props) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    // Simula delay e validação fake para MVP
    await new Promise((res) => setTimeout(res, 600));

    // Troque por sua regra/API real!
    if (email === "admin@vagafogo.com" && password === "vagafogo123") {
      onLogin("token-fake");
    } else {
      setError("E-mail ou senha incorretos.");
    }
    setLoading(false);
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-neutral-950 p-4 relative overflow-hidden">
      {/* Marca d'água sutil ao fundo */}
      <img
        src="/icon.png"
        alt=""
        aria-hidden
        className="pointer-events-none select-none absolute -right-20 -bottom-24 w-[28rem] opacity-[0.06]"
      />

      <div className="w-full max-w-md relative z-10">
        {/* Logo e Título */}
        <div className="text-center mb-8 animate-fade-in">
          <div className="inline-flex items-center justify-center w-20 h-20 bg-white/5 border border-white/10 rounded-2xl mb-4 animate-float overflow-hidden">
            <img src="/icon.png" alt="Atom Chatbot" className="w-14 h-14 object-contain" />
          </div>
          <h1 className="text-4xl font-bold text-white mb-2 tracking-tight">
            Atom Chatbot
          </h1>
          <p className="text-white/50 text-lg">
            Painel Administrativo
          </p>
        </div>

        {/* Formulário */}
        <form
          onSubmit={handleSubmit}
          className="bg-white rounded-3xl shadow-2xl p-8 space-y-6 animate-slide-up"
        >
          <div className="space-y-4">
            <div className="relative group">
              <input
                type="email"
                className="w-full px-4 py-4 bg-neutral-50 border-2 border-neutral-200 rounded-xl text-neutral-900 placeholder-neutral-400 focus:border-neutral-900 focus:bg-white focus:outline-none transition-all duration-300 group-hover:border-neutral-300"
                placeholder="Digite seu e-mail"
                value={email}
                autoComplete="username"
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
                required
              />
            </div>

            <div className="relative group">
              <input
                type={showPassword ? "text" : "password"}
                className="w-full px-4 py-4 pr-12 bg-neutral-50 border-2 border-neutral-200 rounded-xl text-neutral-900 placeholder-neutral-400 focus:border-neutral-900 focus:bg-white focus:outline-none transition-all duration-300 group-hover:border-neutral-300"
                placeholder="Digite sua senha"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={loading}
                autoComplete="current-password"
                required
              />
              <button
                type="button"
                className="absolute right-4 top-1/2 transform -translate-y-1/2 text-neutral-400 hover:text-neutral-900 transition-colors duration-200"
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? <FaEyeSlash size={20} /> : <FaEye size={20} />}
              </button>
            </div>
          </div>

          {error && (
            <div className="bg-neutral-100 border border-neutral-300 rounded-xl p-4 animate-shake">
              <p className="text-neutral-800 text-sm font-medium">{error}</p>
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full bg-neutral-900 text-white rounded-xl py-4 px-6 font-semibold text-lg hover:bg-neutral-700 focus:outline-none focus:ring-4 focus:ring-neutral-900/20 transition-all duration-300 transform hover:scale-[1.01] active:scale-[0.98] disabled:opacity-70 disabled:cursor-not-allowed disabled:transform-none flex items-center justify-center space-x-2"
          >
            {loading ? (
              <>
                <div className="animate-spin rounded-full h-5 w-5 border-2 border-white border-t-transparent"></div>
                <span>Entrando...</span>
              </>
            ) : (
              <span>Entrar no Painel</span>
            )}
          </button>
        </form>

        {/* Footer */}
        <div className="text-center mt-8 animate-fade-in-delay">
          <p className="text-white/40 text-sm">
            © {new Date().getFullYear()} Atom Chatbot — Todos os direitos reservados
          </p>
        </div>
      </div>

      <style>{`
        @keyframes fade-in {
          from { opacity: 0; transform: translateY(-20px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @keyframes slide-up {
          from { opacity: 0; transform: translateY(30px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @keyframes float {
          0%, 100% { transform: translateY(0); }
          50% { transform: translateY(-8px); }
        }
        @keyframes shake {
          0%, 100% { transform: translateX(0); }
          25% { transform: translateX(-5px); }
          75% { transform: translateX(5px); }
        }
        @keyframes fade-in-delay {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        .animate-fade-in { animation: fade-in 0.8s ease-out; }
        .animate-slide-up { animation: slide-up 0.6s ease-out 0.2s both; }
        .animate-float { animation: float 3s ease-in-out infinite; }
        .animate-shake { animation: shake 0.5s ease-in-out; }
        .animate-fade-in-delay { animation: fade-in-delay 1s ease-out 0.4s both; }
      `}</style>
    </div>
  );
}
