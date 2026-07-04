import { useState } from "react";
import {
  FaUserCircle, FaWhatsapp, FaEdit, FaBars, FaComments, FaHeadset, FaSignOutAlt,
  FaChevronLeft, FaChevronRight, FaSlidersH,
} from "react-icons/fa";

type TabKey = "atendimentos" | "whatsapp" | "prompt" | "agente" | "config";

type Props = {
  onLogout: () => void;
  tab: TabKey;
  onTabChange: (tab: TabKey) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
};

export default function Navbar({ onLogout, tab, onTabChange, collapsed, onToggleCollapse }: Props) {
  const [open, setOpen] = useState(false);
  const [menuMobile, setMenuMobile] = useState(false);

  const menus = [
    { key: "atendimentos", label: "Atendimentos", icon: <FaHeadset />, description: "Caixa de entrada" },
    { key: "prompt", label: "Prompt do Assistente", icon: <FaEdit />, description: "Configurar comportamento" },
    { key: "whatsapp", label: "Configurar WhatsApp", icon: <FaWhatsapp />, description: "Integração WhatsApp" },
    { key: "agente", label: "Teste do Agente", icon: <FaComments />, description: "Testar conversas" },
    { key: "config", label: "Configurações", icon: <FaSlidersH />, description: "Tempo de resposta" },
  ];

  return (
    <>
      {/* Botão Hamburguer: apenas mobile */}
      <button
        className="md:hidden fixed top-4 left-4 z-50 bg-neutral-900 text-white p-3 rounded-full shadow-lg hover:bg-neutral-700 transition-all duration-300"
        onClick={() => setMenuMobile(true)}
        aria-label="Abrir menu"
      >
        <FaBars size={20} />
      </button>

      {/* Sidebar */}
      <aside className={`
        fixed top-0 left-0 h-full bg-neutral-950 shadow-2xl z-40
        flex flex-col
        transition-all duration-300 ease-in-out
        ${collapsed ? "w-20" : "w-72"}
        ${menuMobile ? "translate-x-0" : "-translate-x-full"}
        md:translate-x-0
        border-r border-white/10
     `}>
        {/* Logo + colapsar */}
        <div className={`flex items-center px-4 pt-6 pb-5 border-b border-white/10 ${collapsed ? "justify-center" : "gap-3"}`}>
          <div className="flex items-center justify-center w-11 h-11 bg-white/10 border border-white/10 rounded-xl overflow-hidden shrink-0">
            <img src="/icon.png" alt="Atom Chatbot" className="w-8 h-8 object-contain" />
          </div>
          {!collapsed && (
            <div className="flex-1 min-w-0">
              <h1 className="text-xl font-bold text-white tracking-tight truncate">Atom Chatbot</h1>
              <p className="text-white/50 text-xs font-medium">Painel Admin</p>
            </div>
          )}
        </div>

        {/* Botão colapsar (desktop) */}
        <button
          onClick={onToggleCollapse}
          className="hidden md:flex items-center justify-center mx-3 mt-3 mb-1 py-1.5 rounded-lg text-white/50 hover:text-white hover:bg-white/5 transition-colors"
          title={collapsed ? "Expandir menu" : "Recolher menu"}
        >
          {collapsed ? <FaChevronRight size={14} /> : <FaChevronLeft size={14} />}
        </button>

        {/* Menu */}
        <div className="flex-1 flex flex-col justify-between overflow-y-auto">
          <nav className="flex flex-col px-3 py-3 space-y-1">
            {menus.map((item) => {
              const ativo = tab === item.key;
              return (
                <button
                  key={item.key}
                  onClick={() => { onTabChange(item.key as TabKey); setMenuMobile(false); }}
                  title={collapsed ? item.label : undefined}
                  className={`group flex items-center ${collapsed ? "justify-center" : "gap-3"} w-full px-3 py-3 rounded-xl text-left font-medium transition-all duration-200 ${
                    ativo ? "bg-white/10" : "hover:bg-white/5"
                  }`}
                >
                  <div className={`flex items-center justify-center w-10 h-10 rounded-lg shrink-0 transition-all duration-200 ${
                    ativo ? "bg-white text-neutral-900 shadow-lg" : "bg-white/10 text-white/70 group-hover:text-white"
                  }`}>
                    {item.icon}
                  </div>
                  {!collapsed && (
                    <div className="flex-1 min-w-0">
                      <div className={`font-semibold truncate ${ativo ? "text-white" : "text-white/80 group-hover:text-white"}`}>
                        {item.label}
                      </div>
                      <div className={`text-xs truncate ${ativo ? "text-white/60" : "text-white/40"}`}>
                        {item.description}
                      </div>
                    </div>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Usuário */}
          <div className="px-3 py-4 border-t border-white/10">
            <div className="relative">
              <button
                onClick={() => setOpen((v) => !v)}
                className={`flex items-center ${collapsed ? "justify-center" : "gap-3"} w-full px-3 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 transition-all duration-200`}
                aria-label="Menu usuário"
                title={collapsed ? "Conta" : undefined}
              >
                <div className="flex items-center justify-center w-9 h-9 bg-white rounded-full shrink-0">
                  <FaUserCircle className="text-neutral-900 text-lg" />
                </div>
                {!collapsed && (
                  <div className="flex-1 text-left min-w-0">
                    <div className="text-white font-medium truncate">Administrador</div>
                    <div className="text-white/50 text-sm">Online</div>
                  </div>
                )}
              </button>

              {open && (
                <div className="absolute bottom-full left-0 right-0 mb-2 bg-white rounded-xl shadow-2xl border border-neutral-200 animate-fade-in-up overflow-hidden min-w-44">
                  <button
                    className="w-full px-4 py-3 text-left hover:bg-neutral-100 transition-colors flex items-center gap-3 text-neutral-800 font-medium"
                    onClick={() => { onLogout(); setOpen(false); }}
                  >
                    <FaSignOutAlt className="text-neutral-900" />
                    Sair
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        <style>{`
          @keyframes fade-in-up { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }
          .animate-fade-in-up { animation: fade-in-up 0.2s ease-out; }
        `}</style>
      </aside>

      {/* Overlay mobile */}
      {menuMobile && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-30 md:hidden" onClick={() => setMenuMobile(false)} />
      )}
    </>
  );
}
