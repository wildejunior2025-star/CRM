import { BrowserRouter, Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom'
import { useEffect, lazy, Suspense } from 'react'
import { useAuth } from './hooks/useAuth'
import ErroNaTela from './components/ErroNaTela'
import { homeDoPerfil, usaPainelDePedidos } from './lib/homeDoPerfil'
import { portalNoGestor } from './lib/portalNoGestor'

/* ── Telas que só carregam quando alguém entra nelas ────────────────────
 * O sistema inteiro era UM arquivo de 2 MB: quem abria o gestor baixava
 * junto o cardápio do cliente, o checkout, o app do entregador, o portal e
 * o super admin — telas que ele nunca abre. No celular e em internet ruim
 * isso é a demora da abertura.
 *
 * Estas 30 estão marcadas com `lazy`: ficam num pedaço separado, buscado só
 * quando a rota é aberta. Todas são de OUTRO perfil (cliente, entregador,
 * super admin) ou de outro subdomínio, então nenhuma delas divide sessão com
 * o gestor. As telas do gestor continuam vindo juntas, como antes.
 *
 * De quebra: com o código em pedaços, mudar uma tela troca só o pedaço dela.
 * Antes qualquer mudança renomeava o arquivo único e TODO aparelho baixava
 * os 2 MB outra vez a cada deploy.
 */

// Enquanto o pedaço da tela chega. Fica no lugar do conteúdo, sem piscar a
// página inteira nem mexer no que já está desenhado em volta.
function TelaCarregando() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center',
      minHeight: '60vh', padding: 24, color: 'var(--text-muted, #9aa0b5)', fontSize: 14 }}>
      Carregando...
    </div>
  )
}

const PUBLIC_PREFIXES = ['/login', '/cadastro', '/reset-password', '/entrar', '/termos', '/privacidade', '/excluir-conta', '/lojas', '/loja/', '/checkout', '/pedido/', '/cadastro-cliente', '/cadastro-admin', '/cadastro-vendedor', '/mesa/', '/c/', '/ligacoes', '/pagar/', '/baixar-impressora']

// Domínios em que a raiz "/" mostra a landing de marketing (visitante deslogado).
// Nos subdomínios (app./admin./gestor./lojaonline.) a raiz mantém o fluxo antigo.
function isDominioLanding() {
  if (typeof window === 'undefined') return false
  const h = window.location.hostname
  return h === 'fwcinter.com' || h === 'www.fwcinter.com' || h === 'localhost' || h === '127.0.0.1'
}

// Element da raiz "/": deslogado no domínio principal → landing de vendas;
// caso contrário, comportamento atual (CRM protegido com Layout).
function LayoutOrLanding() {
  const { session, loading } = useAuth()
  const { pathname } = useLocation()
  const naRaiz = pathname === '/'
  if (naRaiz && isDominioLanding() && !loading && !session) {
    return <Landing />
  }
  // ESTE é o portão do Portal inteiro: ele embrulha todas as telas do Layout, e
  // quem não está aqui é devolvido pra home do perfil dele ANTES de qualquer
  // guard de rota. O vendedor nunca esteve na lista — por isso ele caía no
  // /painel mesmo com as rotas dele liberadas (13/10/2026).
  //
  // De quebra, isto explica por que a "Entrada de estoque" do vendedor (mig
  // 0319, de 10/10) nunca chegou a abrir: a rota aceitava vendedor, a RLS
  // também, e este portão barrava antes das duas.
  return (
    <ProtectedRoute roles={['admin', 'garcom', 'cozinheiro', 'vendedor']}>
      <Layout />
    </ProtectedRoute>
  )
}

function HostnameRedirect() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { profile, empresa, loading } = useAuth()
  useEffect(() => {
    if (loading) return
    const h = window.location.hostname
    const isPublic = PUBLIC_PREFIXES.some(p => pathname.startsWith(p))
    if (isPublic) return
    const perfil = profile?.perfil

    // Super admin SEM loja não usa o gestor (/painel é por loja): sai sozinho pro
    // painel dele. Se estiver impersonando uma loja (tem empresa), deixa usar.
    if (perfil === 'super_admin' && !empresa && pathname.startsWith('/painel')) {
      if (!pathname.startsWith('/super-admin')) navigate(h === 'gestor.fwcinter.com' ? '/escolher-loja' : '/super-admin', { replace: true })
      return
    }

    // Loja que SÓ emite nota (nota_avulsa sem delivery — Auto Mec, 04/12/2026):
    // não tem pedido nenhum, então o gestor de pedidos é tela vazia. Em qualquer
    // domínio, dono e vendedor vão pra tela de emitir nota.
    if ((perfil === 'admin' || perfil === 'vendedor')
        && empresa?.nota_avulsa === true && empresa?.modulos?.delivery === false) {
      if (!pathname.startsWith('/nota-avulsa') && !pathname.startsWith('/mensalidade') && pathname !== '/login') {
        navigate('/nota-avulsa', { replace: true })
      }
      return
    }

    // Vendedor: o lugar dele é o gestor de pedidos (/painel) — menos quando ele
    // ESTÁ NO PORTAL.
    //
    // 13/10/2026: o vendedor ganhou cinco seções no Portal (Dashboard, Vendas,
    // Clientes, Catálogo e WhatsApp). Só que este empurrão valia em QUALQUER
    // domínio: ela entrava em portal.fwcinter.com, fazia login e era cuspida no
    // gestor antes de ver qualquer coisa — e não tinha como ficar, porque o
    // empurrão se repetia a cada navegação.
    //
    // No Portal quem decide o que ela abre é o guard de CADA rota (roles), que
    // é onde a permissão já está escrita. Aqui não precisa de lista nenhuma.
    // Exceção fora do Portal: a entrada de estoque, que é trabalho dela quando
    // a carga chega. Ela só SOMA — tirar do estoque sem venda mora no
    // Financeiro, do dono.
    if (perfil === 'vendedor') {
      // Entrou no Portal pelo botão da barra do gestor: mesmo caso do domínio do Portal.
      if (h === 'portal.fwcinter.com' || portalNoGestor()) return
      if (!pathname.startsWith('/painel') && !pathname.startsWith('/entrada-estoque') && pathname !== '/login') {
        navigate('/painel', { replace: true })
      }
      return
    }

    if (h === 'app.fwcinter.com') {
      // Domínio do app é exclusivo do cliente. Admin/vendedor de empresa que
      // caírem aqui (ex.: impersonação por magic link) usam o CRM nas rotas raiz;
      // super_admin vai para a área dele. Só o cliente (ou não logado) vai ao portal.
      if (perfil === 'admin' || perfil === 'vendedor' || perfil === 'garcom' || perfil === 'cozinheiro') return
      if (perfil === 'super_admin') {
        if (!pathname.startsWith('/super-admin')) navigate('/super-admin', { replace: true })
        return
      }
      if (!pathname.startsWith('/portal')) navigate('/portal', { replace: true })
    } else if (h === 'admin.fwcinter.com') {
      // Admin/vendedor impersonado não pode ser forçado para /super-admin (geraria loop):
      // usa o CRM da empresa nas rotas raiz.
      if (perfil === 'admin' || perfil === 'vendedor' || perfil === 'garcom' || perfil === 'cozinheiro') return
      if (perfil === 'cliente') {
        // Super admin "entrar como cliente": mantém no mesmo domínio (backup p/ voltar funciona por origem).
        if (localStorage.getItem('crm_superadmin_backup')) {
          if (!pathname.startsWith('/portal')) navigate('/portal', { replace: true })
          return
        }
        // Cliente de verdade pertence ao app, não ao painel admin → manda pro domínio do app.
        // (Antes ia pra /super-admin e entrava em loop com o ProtectedRoute → tela branca.)
        window.location.replace('https://app.fwcinter.com/portal')
        return
      }
      if (!pathname.startsWith('/super-admin') && pathname !== '/login') {
        navigate('/super-admin', { replace: true })
      }
    } else if (h === 'gestor.fwcinter.com') {
      // Super admin sem loja fica no painel dele (pra escolher qual loja entrar);
      // o guard lá em cima já cuida.
      // No gestor ele cai na lista de lojas (/escolher-loja); o painel completo
      // continua acessível digitando /super-admin.
      if (perfil === 'super_admin' && !empresa) {
        if (!pathname.startsWith('/super-admin') && !pathname.startsWith('/escolher-loja')) navigate('/escolher-loja', { replace: true })
        return
      }
      // Aqui morava um loop: mandava TODO MUNDO pro /painel, mas o /painel só
      // aceita admin, super_admin e vendedor. Garçom chegava lá, o guard da rota
      // devolvia ele pro salão, e daqui ele era empurrado pro /painel de novo —
      // sem parar.
      if (usaPainelDePedidos(perfil)) {
        // Dono que abriu o Portal pelo botão da barra do gestor: deixa navegar.
        if (portalNoGestor()) return
        // /mensalidade também: é onde o dono paga a mensalidade (mig 0263).
        // `/entrada-estoque` entra na lista porque é tela de operação: quem
        // recebe a carga está no gestor, não no portal do dono.
        if (!pathname.startsWith('/painel') && !pathname.startsWith('/mensalidade')
            && !pathname.startsWith('/entrada-estoque') && pathname !== '/login') {
          navigate('/painel', { replace: true })
        }
        return
      }
      // Garçom e cozinheiro: só empurra quem chegou na RAIZ. Empurrar de
      // qualquer outra rota prendia eles numa tela só — o botão "Minhas mesas"
      // piscava e voltava pro Salão, porque este redirect desfazia o clique.
      // O que eles não podem abrir já é barrado pelo guard de cada rota.
      if (pathname === '/') navigate(homeDoPerfil(perfil), { replace: true })
    }
  }, [pathname, navigate, profile, empresa, loading])
  return null
}
import { AuthProvider } from './context/AuthContext'
import { BrandingProvider } from './context/BrandingContext'
import ProtectedRoute from './components/ProtectedRoute'
import Layout from './components/Layout'
import PortalLayout from './components/PortalLayout'
import SuperAdminLayout from './components/SuperAdminLayout'
import MensalidadeGate from './components/MensalidadeGate'
import Login from './pages/Login'
const Cadastro = lazy(() => import('./pages/Cadastro'))
const CadastroCliente = lazy(() => import('./pages/CadastroCliente'))
const Dashboard = lazy(() => import('./pages/Dashboard'))
const Upgrade = lazy(() => import('./pages/Upgrade'))
const SuperAdminVideos = lazy(() => import('./pages/SuperAdminVideos'))
const SuperAdminAssistente = lazy(() => import('./pages/SuperAdminAssistente'))
const SuperAdminEscritorio = lazy(() => import('./pages/SuperAdminEscritorio'))
const Clientes = lazy(() => import('./pages/Clientes'))
const Produtos = lazy(() => import('./pages/Produtos'))
const BannersIA = lazy(() => import('./pages/BannersIA'))
const CardapioIfood = lazy(() => import('./pages/CardapioIfood'))
const CategoriasComplemento = lazy(() => import('./pages/CategoriasComplemento'))
const FichaTecnica = lazy(() => import('./pages/FichaTecnica'))
const EstoqueHub = lazy(() => import('./pages/EstoqueHub'))
const EntradaEstoque = lazy(() => import('./pages/EntradaEstoque'))
const Caixa = lazy(() => import('./pages/Caixa'))
const Financeiro = lazy(() => import('./pages/Financeiro'))
const Fidelidade = lazy(() => import('./pages/Fidelidade'))
const Relatorios = lazy(() => import('./pages/Relatorios'))
const Usuarios = lazy(() => import('./pages/Usuarios'))
const PortalHome = lazy(() => import('./pages/PortalHome'))
const PortalLoja = lazy(() => import('./pages/PortalLoja'))
const PortalPedidos = lazy(() => import('./pages/PortalPedidos'))
const PortalPerfil = lazy(() => import('./pages/PortalPerfil'))
const PortalFiado = lazy(() => import('./pages/PortalFiado'))
const PortalIndicacoes = lazy(() => import('./pages/PortalIndicacoes'))
const SuperAdminDashboard = lazy(() => import('./pages/SuperAdminDashboard'))
const SuperAdminMLM = lazy(() => import('./pages/SuperAdminMLM'))
const SuperAdminEmpresas = lazy(() => import('./pages/SuperAdminEmpresas'))
const EscolherLoja = lazy(() => import('./pages/EscolherLoja'))
const SuperAdminClientes = lazy(() => import('./pages/SuperAdminClientes'))
const SuperAdminComissoes = lazy(() => import('./pages/SuperAdminComissoes'))
const SuperAdminWhatsApp = lazy(() => import('./pages/SuperAdminWhatsApp'))
const SuperAdminConfig = lazy(() => import('./pages/SuperAdminConfig'))
const SuperAdminPagamentos = lazy(() => import('./pages/SuperAdminPagamentos'))
const SuperAdminRedeMapa = lazy(() => import('./pages/SuperAdminRedeMapa'))
const SuperAdminEmpresaRede = lazy(() => import('./pages/SuperAdminEmpresaRede'))
const SuperAdminFinanceiro = lazy(() => import('./pages/SuperAdminFinanceiro'))
const SuperAdminDespesas = lazy(() => import('./pages/SuperAdminDespesas'))
const CadastroRef = lazy(() => import('./pages/CadastroRef'))
const CadastroAdmin = lazy(() => import('./pages/CadastroAdmin'))
const CadastroVendedor = lazy(() => import('./pages/CadastroVendedor'))
const MinhaLoja = lazy(() => import('./pages/MinhaLoja'))
const PedidosDelivery = lazy(() => import('./pages/PedidosDelivery'))
const Avaliacoes = lazy(() => import('./pages/Avaliacoes'))
const PainelPedidos = lazy(() => import('./pages/PainelPedidos'))
const PainelEntregador = lazy(() => import('./pages/PainelEntregador'))
const ResetPassword = lazy(() => import('./pages/ResetPassword'))
const WhatsAppConfig = lazy(() => import('./pages/WhatsAppConfig'))
const WhatsAppConversas = lazy(() => import('./pages/WhatsAppConversas'))
const EntregadoresHistorico = lazy(() => import('./pages/EntregadoresHistorico'))
const BotTeste = lazy(() => import('./pages/BotTeste'))
const DeliveryLojas = lazy(() => import('./pages/DeliveryLojas'))
const DeliveryLoja = lazy(() => import('./pages/DeliveryLoja'))
const DeliveryCheckout = lazy(() => import('./pages/DeliveryCheckout'))
const DeliveryPedido = lazy(() => import('./pages/DeliveryPedido'))
const MeusPedidos = lazy(() => import('./pages/MeusPedidos'))
const LojaOnlineHome = lazy(() => import('./pages/LojaOnlineHome'))
const RaioEntrega = lazy(() => import('./pages/RaioEntrega'))
const HorariosLoja = lazy(() => import('./pages/HorariosLoja'))
const Encomendas = lazy(() => import('./pages/Encomendas'))
const NotasFiscais = lazy(() => import('./pages/NotasFiscais'))
const NotaAvulsa = lazy(() => import('./pages/NotaAvulsa'))

// Quem só emite nota (empresas.nota_avulsa, sem o módulo de delivery) cai direto
// na tela de emitir nota em vez do Dashboard de vendas, que pra ele é vazio.
function InicioDoPortal() {
  const { empresa } = useAuth()
  if (empresa?.nota_avulsa === true && empresa?.modulos?.delivery === false) return <Navigate to="/nota-avulsa" replace />
  return <Dashboard />
}
const WhatsAppCreditos = lazy(() => import('./pages/WhatsAppCreditos'))
const MinhaMensalidade = lazy(() => import('./pages/MinhaMensalidade'))
const SuperAdminMensalidades = lazy(() => import('./pages/SuperAdminMensalidades'))
const AssistenteIA = lazy(() => import('./pages/AssistenteIA'))
const Termos = lazy(() => import('./pages/Termos'))
const Privacidade = lazy(() => import('./pages/Privacidade'))
const PagarMensalidade = lazy(() => import('./pages/PagarMensalidade'))
const ExcluirConta = lazy(() => import('./pages/ExcluirConta'))
const ServicoPresencial = lazy(() => import('./pages/ServicoPresencial'))
const PresencialMesas = lazy(() => import('./pages/PresencialMesas'))
const PresencialSalao = lazy(() => import('./pages/PresencialSalao'))
const PresencialCozinha = lazy(() => import('./pages/PresencialCozinha'))
const PresencialHistorico = lazy(() => import('./pages/PresencialHistorico'))
const PresencialDesfeitos = lazy(() => import('./pages/PresencialDesfeitos'))
const PresencialReservas = lazy(() => import('./pages/PresencialReservas'))
const MesaCardapio = lazy(() => import('./pages/MesaCardapio'))
const ClienteLink = lazy(() => import('./pages/ClienteLink'))
const ConfirmarLocal = lazy(() => import('./pages/ConfirmarLocal'))
const PaginaNaoEncontrada = lazy(() => import('./pages/PaginaNaoEncontrada'))
const Landing = lazy(() => import('./pages/Landing'))
const TourSistema = lazy(() => import('./pages/TourSistema'))
const ConfigurarLoja = lazy(() => import('./pages/ConfigurarLoja'))
const AcademiaApp = lazy(() => import('./pages/academia/AcademiaApp'))
const LigacoesApp = lazy(() => import('./pages/ligacoes/LigacoesApp'))
const BaixarImpressora = lazy(() => import('./pages/BaixarImpressora'))
const AdminLigacoes = lazy(() => import('./pages/ligacoes/AdminLigacoes'))

export default function App() {
  // lojaonline.fwcinter.com — vitrine pública da loja (sem login).
  // lojaonline.fwcinter.com/{slug} abre o catálogo daquela loja.
  const isLojaOnline = typeof window !== 'undefined'
    && window.location.hostname === 'lojaonline.fwcinter.com'

  // academia.fwcinter.com — sistema da academia, com o tablet de
  // reconhecimento facial na recepção (mig 0276). Roteamento próprio.
  if (typeof window !== 'undefined' && window.location.hostname === 'academia.fwcinter.com') {
    return (
      <BrandingProvider>
      <AuthProvider>
        <Suspense fallback={<TelaCarregando />}>
          <AcademiaApp />
        </Suspense>
      </AuthProvider>
      </BrandingProvider>
    )
  }

  if (isLojaOnline) {
    return (
      <BrandingProvider>
      <AuthProvider>
        <BrowserRouter>
          <Suspense fallback={<TelaCarregando />}>
          <Routes>
            {/* Sem marketplace: cada cliente só acessa a loja pelo link dela */}
            <Route path="/" element={<LojaOnlineHome />} />
            <Route path="/lojas" element={<LojaOnlineHome />} />
            <Route path="/checkout" element={<DeliveryCheckout />} />
            <Route path="/pedido/:id" element={<DeliveryPedido />} />
            <Route path="/meus-pedidos" element={<MeusPedidos />} />
            <Route path="/mesa/:token" element={<MesaCardapio />} />
            <Route path="/c/:token" element={<ClienteLink />} />
            {/* Cliente confere no mapa o ponto exato da entrega (mig 0238) */}
            <Route path="/local/:token" element={<ConfirmarLocal />} />
            {/* Link antigo por id (ex: loja sem slug) — resolve por id no DeliveryLoja */}
            <Route path="/loja/:id" element={<DeliveryLoja />} />
            <Route path="/:slug" element={<DeliveryLoja />} />
            <Route path="*" element={<PaginaNaoEncontrada />} />
          </Routes>
          </Suspense>
        </BrowserRouter>
      </AuthProvider>
      </BrandingProvider>
    )
  }

  return (
    <BrandingProvider>
    <AuthProvider>
      <BrowserRouter>
        <HostnameRedirect />
        {/* Mensalidade atrasada: aviso/pop-up do admin e bloqueio de funcionário (mig 0263) */}
        <MensalidadeGate />
        <ErroNaTela>
        <Suspense fallback={<TelaCarregando />}>
          <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/cadastro" element={<Cadastro />} />
          <Route path="/termos" element={<Termos />} />
          <Route path="/ver/:sistema" element={<TourSistema />} />
          <Route path="/privacidade" element={<Privacidade />} />
          <Route path="/pagar/:token" element={<PagarMensalidade />} />
          <Route path="/excluir-conta" element={<ExcluirConta />} />
          <Route path="/lojas" element={<DeliveryLojas />} />
          <Route path="/loja/:id" element={<DeliveryLoja />} />
          <Route path="/checkout" element={<DeliveryCheckout />} />
          <Route path="/pedido/:id" element={<DeliveryPedido />} />
          <Route path="/meus-pedidos" element={<MeusPedidos />} />
          {/* Autoatendimento por QR da mesa (público, sem login) */}
          <Route path="/mesa/:token" element={<MesaCardapio />} />
          {/* Link do cliente: pedido + conta do fiado, sem login (mig 0147) */}
          <Route path="/c/:token" element={<ClienteLink />} />
          {/* Cliente confere no mapa o ponto exato da entrega (mig 0238) */}
          <Route path="/local/:token" element={<ConfirmarLocal />} />
          {/* Link de indicação unificado — pergunta "sou cliente ou loja" */}
          <Route path="/entrar" element={<CadastroRef />} />
          {/* Cadastro de cliente livre (sem empresa) */}
          <Route path="/cadastro-cliente" element={<CadastroCliente />} />
          {/* Cadastro de cliente via convite de empresa (link antigo ainda funciona) */}
          <Route path="/cadastro-cliente/:empresaId" element={<CadastroCliente />} />
          <Route path="/cadastro-admin/:empresaId" element={<CadastroAdmin />} />
          <Route path="/cadastro-vendedor/:empresaId" element={<CadastroVendedor />} />
          {/* Telemarketing da FWC (mig 0292) — bloco isolado, login próprio */}
          <Route path="/ligacoes" element={<LigacoesApp />} />
          {/* Endereço curto pra baixar o app Impressora FWC no PC do cliente */}
          <Route path="/baixar-impressora" element={<BaixarImpressora />} />
          {/* Rota que não existe NUNCA pode virar tela preta. Ela cai aqui e
              diz o que houve — com um botão que recarrega de verdade, que é o
              que resolve quando o aparelho está com uma versão velha guardada. */}
          <Route path="*" element={<PaginaNaoEncontrada />} />

          <Route path="/escolher-loja" element={<ProtectedRoute roles={['super_admin']}><EscolherLoja /></ProtectedRoute>} />

          <Route
            element={
              <ProtectedRoute roles={['super_admin']}>
                <SuperAdminLayout />
              </ProtectedRoute>
            }
          >
            <Route path="/super-admin" element={<SuperAdminDashboard />} />
            <Route path="/super-admin/empresas" element={<SuperAdminEmpresas />} />
            <Route path="/super-admin/clientes" element={<SuperAdminClientes />} />
            <Route path="/super-admin/comissoes" element={<SuperAdminComissoes />} />
            <Route path="/super-admin/whatsapp" element={<SuperAdminWhatsApp />} />
            <Route path="/super-admin/mlm" element={<SuperAdminMLM />} />
            <Route path="/super-admin/config" element={<SuperAdminConfig />} />
            <Route path="/super-admin/pagamentos" element={<SuperAdminPagamentos />} />
            <Route path="/super-admin/rede-mapa" element={<SuperAdminRedeMapa />} />
            <Route path="/super-admin/empresa-rede" element={<SuperAdminEmpresaRede />} />
            <Route path="/super-admin/financeiro" element={<SuperAdminFinanceiro />} />
            <Route path="/super-admin/despesas" element={<SuperAdminDespesas />} />
            <Route path="/super-admin/mensalidades" element={<SuperAdminMensalidades />} />
            <Route path="/super-admin/videos" element={<SuperAdminVideos />} />
            <Route path="/super-admin/assistente" element={<SuperAdminAssistente />} />
            <Route path="/super-admin/escritorio" element={<SuperAdminEscritorio />} />
            <Route path="/super-admin/ligacoes" element={<AdminLigacoes embutido />} />
          </Route>

          <Route element={<LayoutOrLanding />}>
            <Route index element={<ProtectedRoute roles={['admin', 'vendedor']}><InicioDoPortal /></ProtectedRoute>} />
            <Route path="nota-avulsa" element={<ProtectedRoute roles={['admin', 'vendedor']}><NotaAvulsa /></ProtectedRoute>} />
            {/* Convite de upgrade — sem `modulo`, senão bloquearia a si mesma. */}
            <Route path="upgrade" element={<ProtectedRoute><Upgrade /></ProtectedRoute>} />
            <Route path="clientes" element={<ProtectedRoute modulo="clientes"><Clientes /></ProtectedRoute>} />
            {/* "Vendas física" saiu: as vendas presenciais são feitas por Mesa/Balcão
                (Serviço Presencial). Link antigo e atalho salvo caem no painel em
                vez de dar tela branca. */}
            <Route path="vendas" element={<Navigate to="/painel" replace />} />
            <Route path="caixa" element={<ProtectedRoute modulo="caixa"><Caixa /></ProtectedRoute>} />
            <Route path="relatorios" element={<ProtectedRoute modulo="relatorios"><Relatorios /></ProtectedRoute>} />
            <Route
              path="produtos"
              element={<ProtectedRoute roles={['admin', 'vendedor']} modulo="produtos"><Produtos /></ProtectedRoute>}
            />
            <Route
              path="banners-ia"
              element={<ProtectedRoute roles={['admin', 'vendedor']} modulo="produtos"><BannersIA /></ProtectedRoute>}
            />
            {/* Cardápio do iFood: lista separada da de Produtos de propósito — preço e
                nome costumam ser diferentes nos dois, e casar item por item erraria preço. */}
            <Route
              path="cardapio-ifood"
              element={<ProtectedRoute roles={['admin']} modulo="produtos"><CardapioIfood /></ProtectedRoute>}
            />
            <Route
              path="complementos"
              element={<ProtectedRoute roles={['admin', 'vendedor']} modulo="produtos"><CategoriasComplemento /></ProtectedRoute>}
            />
            <Route
              path="ficha-tecnica"
              element={<ProtectedRoute roles={['admin', 'vendedor']} modulo="produtos"><FichaTecnica /></ProtectedRoute>}
            />
            <Route
              path="estoque"
              element={<ProtectedRoute roles={['admin', 'vendedor']} modulo="estoque"><EstoqueHub /></ProtectedRoute>}
            />
            {/* Receber mercadoria é trabalho de quem está no balcão, então o
                vendedor entra aqui — e esta tela SÓ SOMA. Tirar do estoque sem
                venda é desperdício e mora no Financeiro, que é só do dono. */}
            <Route
              path="entrada-estoque"
              element={<ProtectedRoute roles={['admin', 'vendedor']} modulo="estoque"><EntradaEstoque /></ProtectedRoute>}
            />
            <Route
              path="financeiro"
              element={<ProtectedRoute roles={['admin']} modulo="financeiro"><Financeiro /></ProtectedRoute>}
            />
            <Route
              path="fidelidade"
              element={<ProtectedRoute roles={['admin']} modulo="fidelidade"><Fidelidade /></ProtectedRoute>}
            />
            <Route
              path="configurar-loja"
              element={<ProtectedRoute roles={['admin']}><ConfigurarLoja /></ProtectedRoute>}
            />
            <Route
              path="minha-loja"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><MinhaLoja secao="loja" /></ProtectedRoute>}
            />
            <Route
              path="loja-pagamento"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><MinhaLoja secao="pagamentos" /></ProtectedRoute>}
            />
            <Route
              path="loja-integracoes"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><MinhaLoja secao="integracoes" /></ProtectedRoute>}
            />
            <Route
              path="loja-fiscal"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><MinhaLoja secao="fiscal" /></ProtectedRoute>}
            />
            <Route
              path="loja-conta"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><MinhaLoja secao="conta" /></ProtectedRoute>}
            />
            <Route
              path="notas-fiscais"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><NotasFiscais /></ProtectedRoute>}
            />
            <Route
              path="raio-entrega"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><RaioEntrega /></ProtectedRoute>}
            />
            <Route
              path="loja-horarios"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><HorariosLoja /></ProtectedRoute>}
            />
            <Route
              path="encomendas"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><Encomendas /></ProtectedRoute>}
            />
            <Route
              path="presencial"
              element={<ProtectedRoute roles={['admin']} modulo="presencial"><ServicoPresencial /></ProtectedRoute>}
            />
            <Route
              path="presencial/mesas"
              element={<ProtectedRoute roles={['admin']} modulo="presencial"><PresencialMesas /></ProtectedRoute>}
            />
            <Route
              path="presencial/salao"
              element={<ProtectedRoute roles={['admin', 'garcom']}><PresencialSalao /></ProtectedRoute>}
            />
            <Route
              path="presencial/cozinha"
              element={<ProtectedRoute roles={['admin', 'cozinheiro']}><PresencialCozinha /></ProtectedRoute>}
            />
            <Route
              path="presencial/historico"
              element={<ProtectedRoute roles={['admin', 'garcom', 'vendedor']} modulo="presencial"><PresencialHistorico /></ProtectedRoute>}
            />
            {/* Mesma regra de quem entra do histórico: a RLS da tabela é que
                decide se a pessoa vê só o dela ou a loja inteira. */}
            <Route
              path="presencial/desfeitos"
              element={<ProtectedRoute roles={['admin', 'garcom']} modulo="presencial"><PresencialDesfeitos /></ProtectedRoute>}
            />
            <Route
              path="presencial/reservas"
              element={<ProtectedRoute roles={['admin', 'garcom']} modulo="presencial"><PresencialReservas /></ProtectedRoute>}
            />
            <Route
              path="pedidos-delivery"
              element={<ProtectedRoute roles={['admin', 'vendedor']} modulo="delivery"><PedidosDelivery /></ProtectedRoute>}
            />
            <Route
              path="avaliacoes"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><Avaliacoes /></ProtectedRoute>}
            />
            <Route
              path="whatsapp"
              element={<ProtectedRoute roles={['admin', 'super_admin', 'vendedor']} modulo="whatsapp"><WhatsAppConfig /></ProtectedRoute>}
            />
            <Route
              path="whatsapp-conversas"
              element={<ProtectedRoute roles={['admin', 'vendedor']} modulo="whatsapp"><WhatsAppConversas /></ProtectedRoute>}
            />
            <Route
              path="entregadores"
              element={<ProtectedRoute roles={['admin']} modulo="delivery"><EntregadoresHistorico /></ProtectedRoute>}
            />
            <Route
              path="mensalidade"
              element={<ProtectedRoute roles={['admin']}><MinhaMensalidade /></ProtectedRoute>}
            />
            <Route
              path="whatsapp-creditos"
              element={<ProtectedRoute roles={['admin', 'vendedor']} modulo="whatsapp"><WhatsAppCreditos /></ProtectedRoute>}
            />
            <Route
              path="assistente-ia"
              element={<ProtectedRoute roles={['admin']}><AssistenteIA /></ProtectedRoute>}
            />
            <Route
              path="bot-teste"
              element={<ProtectedRoute roles={['admin', 'super_admin']} modulo="whatsapp"><BotTeste /></ProtectedRoute>}
            />
            <Route
              path="usuarios"
              element={<ProtectedRoute roles={['admin']} modulo="funcionarios"><Usuarios /></ProtectedRoute>}
            />
          </Route>

          {/* Gestor de pedidos — tela autônoma, sem sidebar (vendedor fica só aqui) */}
          <Route
            path="/painel"
            element={
              <ProtectedRoute roles={['admin', 'super_admin', 'vendedor']}>
                <PainelPedidos />
              </ProtectedRoute>
            }
          />

          {/* Tela do entregador — autônoma, mobile (entregador fica só aqui) */}
          <Route
            path="/entregas"
            element={
              <ProtectedRoute roles={['entregador', 'admin', 'super_admin']}>
                <PainelEntregador />
              </ProtectedRoute>
            }
          />

          <Route
            path="/portal"
            element={
              <ProtectedRoute>
                <PortalLayout />
              </ProtectedRoute>
            }
          >
            <Route index element={<PortalHome />} />
            <Route path="loja/:empresaId" element={<PortalLoja />} />
            <Route path="pedidos" element={<PortalPedidos />} />
            <Route path="perfil" element={<PortalPerfil />} />
            <Route path="fiado" element={<PortalFiado />} />
            <Route path="indicacoes" element={<PortalIndicacoes />} />
          </Route>
        </Routes>
          </Suspense>
        </ErroNaTela>
      </BrowserRouter>
    </AuthProvider>
    </BrandingProvider>
  )
}
