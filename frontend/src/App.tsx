import { useState } from "react";
import Login from "./components/Login";

import Navbar from "./components/Navbar";
import WhatsappConfig from "./components/WhatsappConfig";
import PromptConfig from "./components/PromptConfig";
import ChatTesteAgente from "./components/ChatTesteAgente";
import Inbox from "./components/Inbox";
import "./App.css";

// TabKey para as abas disponíveis
type TabKey = "atendimentos" | "whatsapp" | "prompt" | "agente";

function App() {
  const [token, setToken] = useState(localStorage.getItem("token") || "");
  const [tab, setTab] = useState<TabKey>("atendimentos");

  const handleLogin = (tk: string) => {
    setToken(tk);
    localStorage.setItem("token", tk);
  };

  const handleLogout = () => {
    setToken("");
    localStorage.removeItem("token");
  };

  if (!token) {
    return <Login onLogin={handleLogin} />;
  }

  const getTabTitle = () => {
    switch (tab) {
      case "atendimentos": return "Atendimentos";
      case "whatsapp": return "Configurar WhatsApp";
      case "prompt": return "Prompt do Assistente";
      case "agente": return "Teste do Agente";
      default: return "Painel";
    }
  };

  const getTabDescription = () => {
    switch (tab) {
      case "atendimentos": return "Acompanhe as conversas e assuma o atendimento quando quiser";
      case "whatsapp": return "Conecte e gerencie a integração com o WhatsApp";
      case "prompt": return "Defina o comportamento e a personalidade do assistente";
      case "agente": return "Teste as conversas do seu chatbot";
      default: return "Bem-vindo ao painel administrativo";
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-white via-neutral-50 to-neutral-100">
      {/* Navbar lateral */}
      <Navbar onLogout={handleLogout} tab={tab} onTabChange={setTab} />

      {/* Conteúdo principal */}
      <main className="md:ml-72 py-8 px-4 md:px-8 min-h-screen">
        {/* Header da página */}
        <div className="mb-8 animate-fade-in">
          <div className="flex items-center gap-4 mb-2">
            <div className="w-1 h-8 bg-neutral-900 rounded-full"></div>
            <h1 className="text-3xl font-bold text-neutral-900 tracking-tight">{getTabTitle()}</h1>
          </div>
          <p className="text-neutral-500 ml-8">{getTabDescription()}</p>
        </div>

        {/* Container do conteúdo */}
        <div className="flex-1 animate-slide-up">
          <div className="bg-white rounded-3xl shadow-soft border border-neutral-200 p-6 md:p-8 min-h-[600px] transition-all duration-300">
            {tab === "atendimentos" && <Inbox />}
            {tab === "whatsapp" && <WhatsappConfig />}
            {tab === "prompt" && <PromptConfig />}
            {tab === "agente" && <ChatTesteAgente />}
          </div>
        </div>

        {/* Footer */}
        <div className="mt-8 text-center animate-fade-in-delay">
          <p className="text-neutral-400 text-sm">
            Atom Chatbot · Painel administrativo
          </p>
        </div>
      </main>

      <style>{`
        @keyframes fade-in {
          from { opacity: 0; transform: translateY(-10px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @keyframes slide-up {
          from { opacity: 0; transform: translateY(20px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @keyframes fade-in-delay {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        .animate-fade-in { animation: fade-in 0.6s ease-out; }
        .animate-slide-up { animation: slide-up 0.8s ease-out 0.2s both; }
        .animate-fade-in-delay { animation: fade-in-delay 1s ease-out 0.4s both; }
      `}</style>
    </div>
  );
}

export default App;
