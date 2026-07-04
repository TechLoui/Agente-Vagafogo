import { useEffect, useState } from "react";
import { onAuthStateChanged, signOut, type User } from "firebase/auth";
import { auth } from "./firebase";
import Login from "./components/Login";

import Navbar from "./components/Navbar";
import WhatsappConfig from "./components/WhatsappConfig";
import PromptConfig from "./components/PromptConfig";
import ChatTesteAgente from "./components/ChatTesteAgente";
import Inbox from "./components/Inbox";
import Configuracoes from "./components/Configuracoes";
import "./App.css";

// TabKey para as abas disponíveis
type TabKey = "atendimentos" | "whatsapp" | "prompt" | "agente" | "config";

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [tab, setTab] = useState<TabKey>("atendimentos");
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  const handleLogout = () => {
    signOut(auth).catch(() => {});
  };

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-neutral-950">
        <div className="atom-spinner w-8 h-8" style={{ borderTopColor: "#fff", borderColor: "rgba(255,255,255,0.2)" }}></div>
      </div>
    );
  }

  if (!user) {
    return <Login />;
  }

  const getTabTitle = () => {
    switch (tab) {
      case "atendimentos": return "Atendimentos";
      case "whatsapp": return "Configurar WhatsApp";
      case "prompt": return "Prompt do Assistente";
      case "agente": return "Teste do Agente";
      case "config": return "Configurações";
      default: return "Painel";
    }
  };

  const getTabDescription = () => {
    switch (tab) {
      case "atendimentos": return "Acompanhe as conversas e assuma o atendimento quando quiser";
      case "whatsapp": return "Conecte e gerencie a integração com o WhatsApp";
      case "prompt": return "Defina o comportamento e a personalidade do assistente";
      case "agente": return "Teste as conversas do seu chatbot";
      case "config": return "Ajuste o tempo de resposta e a digitação do bot";
      default: return "Bem-vindo ao painel administrativo";
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-white via-neutral-50 to-neutral-100">
      <Navbar
        onLogout={handleLogout}
        tab={tab}
        onTabChange={setTab}
        collapsed={collapsed}
        onToggleCollapse={() => setCollapsed((v) => !v)}
      />

      <main className={`${collapsed ? "md:ml-20" : "md:ml-72"} py-8 px-4 md:px-8 min-h-screen transition-all duration-300`}>
        <div className="mb-8 animate-fade-in">
          <div className="flex items-center gap-4 mb-2">
            <div className="w-1 h-8 bg-neutral-900 rounded-full"></div>
            <h1 className="text-3xl font-bold text-neutral-900 tracking-tight">{getTabTitle()}</h1>
          </div>
          <p className="text-neutral-500 ml-8">{getTabDescription()}</p>
        </div>

        <div className="flex-1 animate-slide-up">
          <div className="bg-white rounded-3xl shadow-soft border border-neutral-200 p-6 md:p-8 min-h-[600px] transition-all duration-300">
            {tab === "atendimentos" && <Inbox />}
            {tab === "whatsapp" && <WhatsappConfig />}
            {tab === "prompt" && <PromptConfig />}
            {tab === "agente" && <ChatTesteAgente />}
            {tab === "config" && <Configuracoes />}
          </div>
        </div>

        <div className="mt-8 text-center animate-fade-in-delay">
          <p className="text-neutral-400 text-sm">Atom Chatbot · Painel administrativo</p>
        </div>
      </main>

      <style>{`
        @keyframes fade-in { from { opacity: 0; transform: translateY(-10px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes slide-up { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes fade-in-delay { from { opacity: 0; } to { opacity: 1; } }
        .animate-fade-in { animation: fade-in 0.6s ease-out; }
        .animate-slide-up { animation: slide-up 0.8s ease-out 0.2s both; }
        .animate-fade-in-delay { animation: fade-in-delay 1s ease-out 0.4s both; }
      `}</style>
    </div>
  );
}

export default App;
