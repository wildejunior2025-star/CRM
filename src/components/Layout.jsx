import { useEffect, useState } from 'react'
import { portalNoGestor } from '../lib/portalNoGestor'
import { supabase } from '../lib/supabaseClient'
import TrocarLoja from './TrocarLoja'
import { NavLink, useLocation, useNavigate, useMatch } from 'react-router-dom'
import { useTheme } from '../hooks/useTheme'
import { useAuth } from '../hooks/useAuth'
import { moduloVisivel, moduloBloqueado } from '../lib/modulos'
import { useIfoodAtivo } from '../hooks/useIfoodAtivo'
import { useChamados } from '../hooks/useChamados'
import { useConfigurarLoja } from '../hooks/useConfigurarLoja'
import ThemeToggle from './ThemeToggle'
import SubscriptionGate from './SubscriptionGate'
import InstallPWA from './InstallPWA'
import NotificationBell from './NotificationBell'
import AssistenteLoja from './AssistenteLoja'
import AvisoOffline from './AvisoOffline'
import IaConsumoMini from './IaConsumoMini'
import './Layout.css'

// `mod` liga o item a uma funcionalidade que o Super Admin pode desligar por loja
// (ver src/lib/modulos.js). Itens sem `mod` (Dashboard) ficam sempre visíveis.
const links = [
  { group: 'Operações' },
  // Loja nova: o passo a passo fica no topo até terminar (mig 0273). Depois
  // mora em Minha Loja, pra quem quiser revisar.
  { to: '/configurar-loja', label: 'Configurar Loja', roles: ['admin'], cfg: 'pendente' },
  // O vendedor entra pelo /painel (gestor) e é pra continuar assim — mas se ele
  // vier pro Portal, vê estas cinco: Dashboard, Vendas, Clientes, Catálogo e
  // WhatsApp (decisão do dono, 13/10/2026). A RLS delas foi junto na mig 0325:
  // abrir a rota sem abrir o banco é o erro que já deu três vezes aqui.
  // Nota avulsa (mig 0471): só pra empresa com `nota_avulsa` ligado pelo Super Admin.
  { to: '/nota-avulsa', label: 'Emitir nota fiscal', roles: ['admin', 'vendedor'], avulsa: true },
  { to: '/', label: 'Dashboard', end: true, roles: ['admin', 'vendedor'] },
  {
    // "Vendas física" saiu: quem vende no balcão usa Mesa/Balcão (Serviço
    // Presencial). O grupo agora abre direto no delivery.
    to: '/pedidos-delivery', label: 'Vendas', roles: ['admin', 'vendedor'], mod: 'delivery',
    children: [
      { to: '/pedidos-delivery', label: 'Vendas delivery', roles: ['admin', 'vendedor'], mod: 'delivery' },
      { to: '/entregadores', label: 'Entregadores', roles: ['admin'], mod: 'delivery' },
      // Contas fechadas do salão: é venda, o lugar dele é aqui e não no presencial.
      { to: '/presencial/historico', label: 'Vendas salão', roles: ['admin', 'vendedor'], mod: 'presencial' },
    ],
  },
  { to: '/clientes', label: 'Clientes', roles: ['admin', 'vendedor'], mod: 'clientes' },
  { to: '/usuarios', label: 'Funcionários', roles: ['admin'], mod: 'funcionarios' },
  {
    // Salão, Caixa, Reservas e Mesas saíram daqui: são as MESMAS telas que já
    // estão no /painel, na aba "Mesas". Ficou só a Cozinha (KDS), que o painel
    // não tem. Todas continuam a um clique pelos cards de /presencial.
    to: '/presencial', label: 'Serviço Presencial', roles: ['admin'], mod: 'presencial',
    children: [
      { to: '/presencial/cozinha', label: 'Cozinha (KDS)', roles: ['admin'] },
      { to: '/presencial/desfeitos', label: 'Cancelamentos e remoções', roles: ['admin'], mod: 'presencial' },
    ],
  },
  // Garçom vê o Salão; a Cozinha é só do cozinheiro (vendedor só usa o /painel)
  { to: '/presencial/salao', label: 'Salão', roles: ['garcom'], mod: 'presencial' },
  // O garçom vê o histórico DELE (a mesma tela, filtrada nas mesas que ele atendeu).
  { to: '/presencial/historico', label: 'Minhas mesas', roles: ['garcom'], mod: 'presencial' },
  // Logo abaixo de "Minhas mesas" de propósito: estava no fim daquela tela e
  // o garçom tinha que rolar tudo pra achar.
  { to: '/presencial/desfeitos', label: 'O que desfiz', roles: ['garcom'], mod: 'presencial' },
  { to: '/presencial/cozinha', label: 'Cozinha (KDS)', roles: ['cozinheiro'], mod: 'presencial' },

  {
    to: '/produtos', label: 'Catálogo', roles: ['admin', 'vendedor'], mod: 'produtos',
    children: [
      { to: '/produtos', label: 'Produtos', roles: ['admin', 'vendedor'], mod: 'produtos' },
      { to: '/banners-ia', label: 'Banners com IA', roles: ['admin', 'vendedor'], mod: 'produtos' },
      // `ifood: true` — só aparece pra quem tem loja conectada no iFood (ver useIfoodAtivo).
      { to: '/cardapio-ifood', label: 'Cardápio iFood', roles: ['admin'], mod: 'produtos', ifood: true },
      { to: '/complementos', label: 'Complementos', roles: ['admin', 'vendedor'], mod: 'produtos' },
      { to: '/ficha-tecnica', label: 'Ficha Técnica', roles: ['admin', 'vendedor'], mod: 'produtos' },
    ],
  },
  // Estoque saiu de dentro do Catálogo (27/10/2026): virou a tela única de mercadoria — o que tem,
  // compra, entrou/saiu, contagem, cozinha e conferência. O vendedor vê só "Tem agora" e dá entrada
  // pela tela de balcão (leitor de código de barras); saída continua só pela venda (mig 0319).
  {
    to: '/estoque', label: 'Estoque', roles: ['admin', 'vendedor'], mod: 'estoque',
    children: [
      { to: '/estoque', label: 'Estoque', roles: ['admin', 'vendedor'], mod: 'estoque' },
      { to: '/entrada-estoque', label: 'Entrada rápida (balcão)', roles: ['admin', 'vendedor'], mod: 'estoque' },
    ],
  },

  { group: 'Delivery' },
  {
    to: '/minha-loja', label: 'Minha Loja', roles: ['admin'], mod: 'delivery',
    children: [
      { to: '/configurar-loja', label: 'Configurar Loja', roles: ['admin'], cfg: 'concluido' },
      { to: '/raio-entrega', label: 'Raio de Entrega', roles: ['admin'] },
      { to: '/loja-horarios', label: 'Horários', roles: ['admin'] },
      { to: '/loja-pagamento', label: 'Pagamento', roles: ['admin'] },
      { to: '/loja-integracoes', label: 'Integrações', roles: ['admin'] },
      { to: '/loja-fiscal', label: 'Nota Fiscal', roles: ['admin'] },
      { to: '/notas-fiscais', label: 'Notas emitidas', roles: ['admin'] },
      { to: '/loja-conta', label: 'Conta', roles: ['admin'] },
      { to: '/mensalidade', label: 'Minha mensalidade', roles: ['admin'] },
    ],
  },
  // Notas dos clientes (mig 0448). Só o dono: tem telefone de cliente na tela.
  { to: '/avaliacoes', label: 'Avaliações', roles: ['admin'], mod: 'delivery' },
  // Agenda de quem vende sob encomenda (mig 0452). `enc: true` = só aparece em
  // loja com a chave "Vendo sob encomenda" ligada pelo Super Admin.
  { to: '/encomendas', label: 'Encomendas', roles: ['admin'], mod: 'delivery', enc: true },
  { group: 'Automação' },
  {
    to: '/whatsapp', label: 'WhatsApp', roles: ['admin', 'super_admin', 'vendedor'], mod: 'whatsapp',
    children: [
      { to: '/whatsapp', label: 'Conexão / Config', roles: ['admin', 'super_admin', 'vendedor'] },
      { to: '/whatsapp-conversas', label: 'Conversas', roles: ['admin', 'vendedor'] },
      { to: '/whatsapp-creditos', label: 'Créditos Bot', roles: ['admin', 'vendedor'] },
      { to: '/bot-teste', label: 'Teste Bot', roles: ['admin', 'super_admin'] },
    ],
  },

  // Sem `mod`: o assistente vem em todo plano. Se dependesse do módulo do
  // WhatsApp, a loja sem bot perderia o robô do Portal junto, que é outro bicho.
  { to: '/assistente-ia', label: 'Assistente IA', roles: ['admin'] },

  { group: 'Financeiro' },
  { to: '/fidelidade', label: 'Indicação e Cashback', roles: ['admin'], mod: 'fidelidade' },
  { to: '/financeiro', label: 'Financeiro', roles: ['admin'], mod: 'financeiro' },
  { to: '/relatorios', label: 'Relatórios', roles: ['admin'], mod: 'relatorios' },
]

// Cliente pedindo atendente no WhatsApp. Some assim que alguém abre a conversa.
function SeloChamado({ n }) {
  if (!n) return null
  return (
    <span className="sidebar-chamado" title={`${n} cliente${n === 1 ? '' : 's'} esperando atendente no WhatsApp`}>
      🔔 {n}
    </span>
  )
}

function ChevronDown({ size = 12 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="6 9 12 15 18 9"/>
    </svg>
  )
}

function HamburgerIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="12" x2="21" y2="12" />
      <line x1="3" y1="18" x2="21" y2="18" />
    </svg>
  )
}

export default function Layout() {
  const { theme, toggleTheme } = useTheme()
  const { user, profile, empresa, logout, voltarSuperAdmin } = useAuth()
  const ifoodAtivo = useIfoodAtivo(empresa?.id)
  // Só o dono é chamado: vendedor e garçom não respondem WhatsApp.
  // Aqui é só o selo, MUDO: quem toca é o gestor de pedidos (/painel), a tela
  // que fica aberta no balcão. No portal o alarme pegava quem estava mexendo em
  // relatório e não tinha como atender.
  const { chamados } = useChamados(
    profile?.perfil === 'admin' ? empresa?.id : null,
    moduloVisivel(empresa, 'whatsapp'),
    false,
  )
  const location = useLocation()
  const navigate = useNavigate()

  // Saiu do gestor pro Portal: a pessoa continua na loja. Sem este sinal o
  // cardápio mostrava "fechada" em 2 minutos (o sinal só saía do /painel).
  useEffect(() => {
    if (!empresa?.id || !portalNoGestor()) return
    const sinal = () => { supabase.from('empresas').update({ last_heartbeat_at: new Date().toISOString() }).eq('id', empresa.id).then(() => {}) }
    sinal()
    const t = setInterval(sinal, 60_000)
    return () => clearInterval(t)
  }, [empresa?.id])

  const cfgLoja = useConfigurarLoja({ ativo: profile?.perfil === 'admin' })
  const cfgPendente = !!cfgLoja.status && !cfgLoja.concluido
  const cfgFaltam = cfgLoja.pendentesObrigatorias.length
  const cfgVisivel = (link) => !link.cfg || (link.cfg === 'pendente' ? cfgPendente : !cfgPendente)

  // Loja nova que ainda não terminou: ao entrar no sistema cai no passo a
  // passo. Uma vez por sessão — se ele sair pra outra tela, não é empurrado de volta.
  useEffect(() => {
    if (!cfgPendente || location.pathname !== '/') return
    try {
      if (sessionStorage.getItem('cfg_loja_auto')) return
      sessionStorage.setItem('cfg_loja_auto', '1')
    } catch { return }
    navigate('/configurar-loja', { replace: true })
  }, [cfgPendente, location.pathname, navigate])

  // Veio do passo a passo pra alguma tela: um botão leva de volta.
  const [cfgVoltar, setCfgVoltar] = useState(false)
  // O número vermelho do menu confere de novo a cada tela enquanto falta
  // coisa: é salvando em outra tela que a etapa se resolve.
  const { recarregar: cfgRecarregar } = cfgLoja
  useEffect(() => { if (cfgPendente) cfgRecarregar() }, [location.pathname]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    try { setCfgVoltar(!!sessionStorage.getItem('cfg_loja_voltar') && location.pathname !== '/configurar-loja') } catch { setCfgVoltar(false) }
  }, [location.pathname])
  const [menuOpen, setMenuOpen] = useState(false)
  // Todos os submenus começam FECHADOS (mais limpo). Abre na setinha quando quiser.
  const [expandidos, setExpandidos] = useState(() => new Set())

  function toggleExpandido(to) {
    setExpandidos(prev => {
      const next = new Set(prev)
      next.has(to) ? next.delete(to) : next.add(to)
      return next
    })
  }

  const temBackupSuperAdmin = !!localStorage.getItem('crm_superadmin_backup')

  async function handleVoltarSuperAdmin() {
    const ok = await voltarSuperAdmin()
    if (ok) navigate('/super-admin')
  }

  // Filtra por papel do usuário E por funcionalidade da loja.
  // Módulo BLOQUEADO continua aparecendo (com cadeado) — é o que faz o dono
  // descobrir que existe e querer o upgrade. Só o OCULTO some daqui.
  const porPerfilEModulo = links.filter(
    (link) => link.group || (link.roles?.includes(profile?.perfil) && moduloVisivel(empresa, link.mod) && (!link.ifood || ifoodAtivo) && (!link.enc || empresa?.encomenda_ativa === true) && (!link.avulsa || empresa?.nota_avulsa === true) && cfgVisivel(link))
  )
  // Remove cabeçalhos de grupo que ficaram sem nenhum item visível abaixo.
  const visibleLinks = porPerfilEModulo.filter((link, i) => {
    if (!link.group) return true
    const proximo = porPerfilEModulo[i + 1]
    return !!proximo && !proximo.group
  })

  function closeMenu() { setMenuOpen(false) }

  return (
    <div className="layout">
      {/* Internet caiu: avisa ANTES da pessoa clicar e descobrir pelo erro. */}
      <AvisoOffline />
      {temBackupSuperAdmin && (
        <button className="impersonate-fab" onClick={handleVoltarSuperAdmin} title="Voltar ao Super Admin">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 12H5M12 5l-7 7 7 7"/>
          </svg>
          <span>Admin</span>
        </button>
      )}

      {/* Top bar — só visível no mobile */}
      <div className="mobile-topbar">
        <button className="mobile-menu-btn" onClick={() => setMenuOpen(true)} aria-label="Abrir menu">
          <HamburgerIcon />
        </button>
        <span className="mobile-topbar-title">{empresa?.nome || 'CRM'}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          <NotificationBell />
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
        </div>
      </div>

      {/* Overlay escuro */}
      <div
        className={`sidebar-overlay${menuOpen ? ' visible' : ''}`}
        onClick={closeMenu}
      />

      {/* Sidebar / drawer */}
      <aside className={`sidebar${menuOpen ? ' open' : ''}`}>
        <div className="sidebar-title">{empresa?.nome || 'CRM'}</div>
        {/* Volta pro gestor de pedidos. /painel existe nos dois domínios com a
            mesma sessão, então serve pra quem veio pelo botão "Portal" do gestor
            (app FWC Gestor) e pra quem entrou direto no portal.fwcinter.com. */}
        {['admin', 'vendedor', 'super_admin'].includes(profile?.perfil) && (
          <button type="button" className="sidebar-link"
            onClick={() => { closeMenu(); navigate('/painel') }}
            style={{
              width: '100%', textAlign: 'left', cursor: 'pointer', fontWeight: 700,
              border: '1px solid var(--primary, #7c3aed)', background: 'rgba(124,58,237,.10)',
              color: 'var(--primary, #7c3aed)', marginBottom: 8,
            }}>
            ← Voltar ao gestor
          </button>
        )}
        <nav>
          {visibleLinks.map((link, i) =>
            link.group ? (
              <span key={`g-${i}`} className="sidebar-group-label">{link.group}</span>
            ) : link.children ? (
              <div key={link.to}>
                <div style={{ display: 'flex', alignItems: 'center' }}>
                  <NavLink
                    to={moduloBloqueado(empresa, link.mod) ? `/upgrade?mod=${link.mod}` : link.to}
                    end={link.end}
                    className={({ isActive }) => isActive ? 'sidebar-link active' : 'sidebar-link'}
                    onClick={closeMenu}
                    style={{ flex: 1, ...(moduloBloqueado(empresa, link.mod) ? { opacity: .6 } : null) }}
                  >
                    {link.label}
                    {link.to === '/whatsapp' && <SeloChamado n={chamados.length} />}
                    {moduloBloqueado(empresa, link.mod) && <span style={{ marginLeft: 6 }} title="Não incluído no seu plano">🔒</span>}
                  </NavLink>
                  <button
                    type="button"
                    onClick={() => toggleExpandido(link.to)}
                    style={{
                      background: 'none', border: 'none', cursor: 'pointer',
                      color: 'var(--text-muted)', padding: '6px 8px',
                      borderRadius: 6, display: 'flex', alignItems: 'center',
                      transition: 'transform 150ms',
                      transform: expandidos.has(link.to) ? 'rotate(0deg)' : 'rotate(-90deg)',
                    }}
                    aria-label="Expandir"
                  >
                    <ChevronDown size={12} />
                  </button>
                </div>
                {expandidos.has(link.to) && (
                  <div style={{ paddingLeft: 12 }}>
                    {link.children
                      .filter(c => c.roles?.includes(profile?.perfil) && moduloVisivel(empresa, c.mod) && (!c.ifood || ifoodAtivo) && cfgVisivel(c))
                      .map(child => (
                        <NavLink
                          key={child.to}
                          to={moduloBloqueado(empresa, child.mod) ? `/upgrade?mod=${child.mod}` : child.to}
                          className={({ isActive }) => isActive ? 'sidebar-link sidebar-sublink active' : 'sidebar-link sidebar-sublink'}
                          onClick={closeMenu}
                          style={moduloBloqueado(empresa, child.mod) ? { opacity: .6 } : undefined}
                        >
                          <span style={{ marginRight: 6, opacity: 0.5, fontSize: 10 }}>└</span>
                          {child.label}
                          {child.to === '/whatsapp-conversas' && <SeloChamado n={chamados.length} />}
                          {moduloBloqueado(empresa, child.mod) && <span style={{ marginLeft: 6 }} title="Não incluído no seu plano">🔒</span>}
                        </NavLink>
                      ))
                    }
                  </div>
                )}
              </div>
            ) : (
              <NavLink
                key={link.to}
                to={moduloBloqueado(empresa, link.mod) ? `/upgrade?mod=${link.mod}` : link.to}
                end={link.end}
                className={({ isActive }) => isActive ? 'sidebar-link active' : 'sidebar-link'}
                onClick={closeMenu}
                style={moduloBloqueado(empresa, link.mod) ? { opacity: .6 } : undefined}
              >
                {link.label}
                {link.cfg === 'pendente' && cfgFaltam > 0 && (
                  <span className="sidebar-cfg-pend" title={`${cfgFaltam} etapa${cfgFaltam > 1 ? 's' : ''} obrigatória${cfgFaltam > 1 ? 's' : ''} faltando`}>{cfgFaltam}</span>
                )}
                {moduloBloqueado(empresa, link.mod) && <span style={{ marginLeft: 6 }} title="Não incluído no seu plano">🔒</span>}
              </NavLink>
            )
          )}
        </nav>
        <div className="sidebar-footer">
          {/* Consumo da IA logo acima do botão dela — os dois no mesmo canto,
              e sempre à vista mesmo pra quem nunca abriu o robô. */}
          <IaConsumoMini />
          <div className="sidebar-notif-row">
            <NotificationBell />
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
          </div>
          {user && (
            <div className="sidebar-user">
              <span className="sidebar-user-email" title={user.email}>
                {user.email}
              </span>
              <TrocarLoja style={{ width: '100%', marginBottom: 8 }} />
              <button type="button" className="btn btn-secondary btn-sm sidebar-logout" onClick={logout}>
                Sair
              </button>
            </div>
          )}
        </div>
      </aside>

      <main className="content">
        <SubscriptionGate />
      </main>

      {/* Fica fora do <main> de propósito: é fixo na tela e acompanha o dono em
          qualquer página do Portal, sem depender de qual tela está aberta. */}
      <AssistenteLoja />

      {cfgVoltar && (
        <button type="button" className="cfg-voltar" onClick={() => navigate('/configurar-loja')}>
          ← Voltar pro passo a passo{cfgPendente && cfgFaltam > 0 ? ` (faltam ${cfgFaltam})` : ''}
        </button>
      )}

      <InstallPWA />
    </div>
  )
}
