import { useState } from "react";
import { FaUserCircle, FaWhatsapp, FaEdit, FaBars, FaComments, FaHeadset, FaSignOutAlt } from "react-icons/fa";

type TabKey = "atendimentos" | "whatsapp" | "prompt" | "agente";

type Props = {
  onLogout: () => void;
  tab: TabKey;
  onTabChange: (tab: TabKey) => void;
};

export default function Navbar({ onLogout, tab, onTabChange }: Props) {
  const [open, setOpen] = useState(false);
  const [menuMobile, setMenuMobile] = useState(false);

  const menus = [
    { key: "atendimentos", label: "Atendimentos", icon: <FaHeadset />, description: "Caixa de entrada" },
    { key: "prompt", label: "Prompt do Assistente", icon: <FaEdit />, description: "Configurar comportamento" },
    { key: "whatsapp", label: "Configurar WhatsApp", icon: <FaWhatsapp />, description: "Integração WhatsApp" },
    { key: "agente", label: "Teste do Agente", icon: <FaComments />, description: "Testar conversas" },
  ];

  return (
    <>
      {/* Botão Hamburguer: apenas mobile */}
      <button
        className="md:hidden fixed top-4 left-4 z-50 bg-neutral-900 text-white p-3 rounded-full shadow-lg hover:bg-neutral-700 transition-all duration-300 transform hover:scale-105"
        onClick={() => setMenuMobile(true)}
        aria-label="Abrir menu"
      >
        <FaBars size={20} />
      </button>

      {/* Sidebar */}
      <aside className={`
        fixed top-0 left-0 h-full w-72 bg-neutral-950 shadow-2xl z-40
        flex flex-col
        transition-all duration-300 ease-in-out
        ${menuMobile ? "translate-x-0" : "-translate-x-full"}
        md:translate-x-0
        border-r border-white/10
     `}>
        {/* Logo e Título */}
        <div className="flex items-center gap-4 px-6 pt-8 pb-6 border-b border-white/10">
          <div className="flex items-center justify-center w-12 h-12 bg-white/10 border border-white/10 rounded-xl overflow-hidden">
            <img src="/icon.png" alt="Atom Chatbot" className="w-9 h-9 object-contain" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-white tracking-tight">Atom Chatbot</h1>
            <p className="text-white/50 text-sm font-medium">Painel Admin</p>
          </div>
        </div>

        {/* Menu Principal */}
        <div className="flex-1 flex flex-col justify-between">
          <nav className="flex flex-col px-4 py-6 space-y-2">
            {menus.map((item, index) => (
              <button
                key={item.key}
                onClick={() => {
                  onTabChange(item.key as TabKey);
                  setMenuMobile(false);
                }}
                className={`group flex items-center gap-4 w-full px-4 py-4 rounded-xl text-left font-medium transition-all duration-300 animate-slide-in ${
                  tab === item.key ? "bg-white/10" : "hover:bg-white/5"
                }`}
                style={{ animationDelay: `${index * 0.1}s` }}
              >
                <div className={`flex items-center justify-center w-10 h-10 rounded-lg transition-all duration-300 ${
                  tab === item.key
                    ? "bg-white text-neutral-900 shadow-lg"
                    : "bg-white/10 text-white/70 group-hover:bg-white/20 group-hover:text-white"
                }`}>
                  {item.icon}
                </div>
                <div className="flex-1">
                  <div className={`font-semibold transition-colors duration-300 ${
                    tab === item.key ? "text-white" : "text-white/80 group-hover:text-white"
                  }`}>
                    {item.label}
                  </div>
                  <div className={`text-xs transition-colors duration-300 ${
                    tab === item.key ? "text-white/60" : "text-white/40 group-hover:text-white/60"
                  }`}>
                    {item.description}
                  </div>
                </div>
                {tab === item.key && (
                  <div className="w-1 h-8 bg-white rounded-full"></div>
                )}
              </button>
            ))}
          </nav>

          {/* Usuário */}
          <div className="px-4 py-6 border-t border-white/10">
            <div className="relative">
              <button
                onClick={() => setOpen((v) => !v)}
                className="flex items-center gap-3 w-full px-4 py-3 rounded-xl bg-white/5 hover:bg-white/10 transition-all duration-300 group"
                aria-label="Menu usuário"
              >
                <div className="flex items-center justify-center w-10 h-10 bg-white rounded-full">
                  <FaUserCircle className="text-neutral-900 text-lg" />
                </div>
                <div className="flex-1 text-left">
                  <div className="text-white font-medium">Administrador</div>
                  <div className="text-white/50 text-sm">Online</div>
                </div>
                <div className="w-2 h-2 bg-white rounded-full"></div>
              </button>

              {open && (
                <div className="absolute bottom-full left-0 right-0 mb-2 bg-white rounded-xl shadow-2xl border border-neutral-200 animate-fade-in-up overflow-hidden">
                  <button
                    className="w-full px-4 py-3 text-left hover:bg-neutral-100 transition-all duration-200 flex items-center gap-3 text-neutral-800 font-medium"
                    onClick={() => {
                      onLogout();
                      setOpen(false);
                    }}
                  >
                    <FaSignOutAlt className="text-neutral-900" />
                    Sair do Sistema
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        <style>{`
          @keyframes fade-in-up {
            from { opacity: 0; transform: translateY(10px); }
            to { opacity: 1; transform: translateY(0); }
          }
          @keyframes slide-in {
            from { opacity: 0; transform: translateX(-20px); }
            to { opacity: 1; transform: translateX(0); }
          }
          .animate-fade-in-up { animation: fade-in-up 0.2s ease-out; }
          .animate-slide-in { animation: slide-in 0.4s ease-out both; }
        `}</style>
      </aside>

      {/* Overlay para fechar o menu mobile */}
      {menuMobile && (
        <div
          className="fixed inset-0 bg-black/60 backdrop-blur-sm z-30 md:hidden animate-fade-in"
          onClick={() => setMenuMobile(false)}
        />
      )}

      <style>{`
        @keyframes fade-in {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        .animate-fade-in { animation: fade-in 0.3s ease-out; }
      `}</style>
    </>
  );
}
