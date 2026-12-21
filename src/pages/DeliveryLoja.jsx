import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate, useParams } from 'react-router-dom'
import { supabase, fetchAll } from '../lib/supabaseClient'
import { iniciarTags, adicionarAoCarrinho, verProduto } from '../lib/tracking'
import { marcarEtapa } from '../lib/funil'
import AvisoCookies from '../components/AvisoCookies'
import { adicionalComplementos, blocosDeOpcoes, cobraPeloMaior, rotuloPrecoOpcao } from '../lib/complementos'
import { categoriaAbertaAgora } from '../lib/horarioCategoria'
import { semAcento } from '../lib/texto'
import { precoPorQuantidade, faixaAplicada, menorFaixa, precoRiscado, mapaFaixasCategoria, comFaixaDaCategoria, somaPorCategoria } from '../lib/precoQuantidade'
import { criarBuscadorDescricao, comDescricaoNasOpcoes } from '../lib/descricaoSabor'
import { abertaAgora, comoFicaNoDia, carregarExcecoes, hojeBR, proximaAbertura } from '../lib/feriados'
import { capturarIndicacao } from '../lib/indicacao'
import './DeliveryLoja.css'

// A regra de "a loja está aberta agora?" mora em src/lib/feriados.js — grade da
// semana + feriado + folga marcada, a MESMA conta que o gestor e o Despesas & Lucro.

function IconArrowLeft() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 12H5M12 5l-7 7 7 7" />
    </svg>
  )
}

function IconPlus({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

function IconMinus({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14" />
    </svg>
  )
}

function IconTrash() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14H6L5 6" />
      <path d="M10 11v6M14 11v6" />
      <path d="M9 6V4h6v2" />
    </svg>
  )
}

function IconCart() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="9" cy="21" r="1" />
      <circle cx="20" cy="21" r="1" />
      <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" />
    </svg>
  )
}

function IconImage() {
  return (
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
      <circle cx="8.5" cy="8.5" r="1.5" />
      <polyline points="21 15 16 10 5 21" />
    </svg>
  )
}

function IconX() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  )
}

function fmt(n) {
  return Number(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// Quantidade digitável. Cliente que leva 20 pacotes de gelo não clica 20 vezes
// no "+" — desiste antes, ou pede pelo WhatsApp e o pedido não passa pela loja.
//
// O campo aceita ficar VAZIO enquanto a pessoa apaga pra digitar outro número;
// se saísse do vazio direto pro carrinho, o item sumia sozinho no meio da
// digitação. Sair vazio devolve o que estava.
function QtdCampo({ valor, onMudar, className = '' }) {
  const [txt, setTxt] = useState(String(valor))
  useEffect(() => { setTxt(String(valor)) }, [valor])
  return (
    <input
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      className={`dloja-qty-input ${className}`.trim()}
      value={txt}
      // 4 dígitos: dá pros 500 picolés que a CDBom vende de verdade e barra o
      // 99999999 digitado sem querer, que a loja só descobre na hora de separar.
      onChange={e => {
        const v = e.target.value.replace(/\D/g, '').slice(0, 4)
        setTxt(v)
        if (v !== '') onMudar(parseInt(v, 10))
      }}
      onFocus={e => e.target.select()}
      onBlur={() => { if (txt === '') setTxt(String(valor)) }}
      aria-label="Quantidade"
    />
  )
}

// A sacola guardada traz o PREÇO de quando foi montada, e ela sobrevive dias no
// celular do cliente. Se a loja mexeu no valor ou criou uma faixa de atacado
// desde então, o pedido fechava no preço velho — foi assim que o #1051 da CDBom
// saiu com 20 pacotes de gelo a R$ 5,00 cada, com o "10+ por R$ 2,25" já
// cadastrado e valendo pra todo mundo.
//
// Pior: item guardado por uma versão antiga da tela vinha SEM `precoBase`, e aí
// nem o +/− do carrinho recalculava (ver comPrecoDaFaixa) — ficava preso no
// preço da unidade por mais que o cliente aumentasse a quantidade.
//
// Aqui a linha é recarimbada com o preço de AGORA, pela quantidade que está na
// sacola. Vale só pro item simples: o montado ("monte sua quentinha") fecha o
// preço na montagem, com o rateio dos sabores, e refazer essa conta por fora
// erraria o atacado.
function reprecificarItemSalvo(item, prod) {
  const qtd = Number(item.quantidade) || 1
  return {
    ...item,
    precoBase: Number(prod.preco),
    categoria: prod.categoria ?? null,
    faixas_preco: prod.faixas_preco ?? [],
    preco_promocional: prod.preco_promocional ?? null,
    preco: precoPorQuantidade(prod.preco, prod.faixas_preco, qtd, prod.preco_promocional),
  }
}

// Leitura que NAO pode sair pela metade. O cardapio e montado com varias
// consultas; se a dos complementos falhar e a tela seguir assim mesmo, TODO
// produto vira "produto sem complemento": o cliente poe a quentinha na sacola
// sem escolher feijao nem proteina, paga o preco base e a cozinha recebe um
// pedido em branco. Entao aqui e tudo ou nada — tenta de novo e, se nao vier,
// quem chama derruba a tela com aviso em vez de servir cardapio quebrado.
async function lerOuFalhar(fn, tentativas = 3) {
  let ultimoErro = null
  for (let i = 0; i < tentativas; i++) {
    const { data, error } = await fn()
    if (!error) return data ?? []
    ultimoErro = error
    await new Promise(r => setTimeout(r, 400 * (i + 1)))
  }
  throw ultimoErro ?? new Error('falha ao carregar o cardapio')
}

export default function DeliveryLoja() {
  const { id, slug } = useParams()
  const navigate = useNavigate()

  const [loja, setLoja] = useState(null)
  // Banners de promoção da loja (mig 0270), só os ativos.
  const [banners, setBanners] = useState([])
  useEffect(() => {
    if (!loja?.id) return
    supabase.from('banners').select('id, produto_id, imagem_url, promocao')
      .eq('empresa_id', loja.id).eq('ativo', true)
      .order('ordem').order('criado_em', { ascending: false }).limit(10)
      .then(({ data }) => setBanners(data ?? []), () => {})
  }, [loja?.id])
  const [produtos, setProdutos] = useState([])
  const [excecoes, setExcecoes] = useState({})  // feriados/folgas da loja (mig 0142)
  const [catOrdem, setCatOrdem] = useState({}) // { nomeCategoria: ordem }
  const [catHorario, setCatHorario] = useState({}) // { nomeCategoria: { inicio, fim } }
  const [catDias, setCatDias] = useState({})       // { nomeCategoria: [0..6] } — vazio = todo dia
  const [loading, setLoading] = useState(true)
  const [catAtiva, setCatAtiva] = useState(null)
  const catRefs = useRef({})
  const navRef = useRef(null)
  const [carrinho, setCarrinho] = useState({})
  // Categorias com faixa própria (mig 0329): nome -> faixas.
  const [catsFaixa, setCatsFaixa] = useState(() => new Map())
  // ── Modo alteração (?alterar=<id do pedido>) ──────────────────────────────
  //
  // "Finalizei e esqueci a Coca." Em vez de uma tela nova com meio cardápio, a
  // própria Loja Online abre com a sacola JÁ CARREGADA com o que ele pediu.
  // Assim ele mexe com o cardápio inteiro na frente — categorias, sabores,
  // preço de atacado, tudo o que já existe aqui — e o botão do fim, em vez de
  // criar pedido, manda o pedido de alteração pra loja autorizar.
  const alterandoId = (() => {
    try {
      const v = new URLSearchParams(window.location.search).get('alterar')
      return /^[0-9a-f-]{36}$/i.test(String(v ?? '')) ? v : null
    } catch { return null }
  })()
  const [pedidoAlterando, setPedidoAlterando] = useState(null)
  const [enviandoAlteracao, setEnviandoAlteracao] = useState(false)
  const [erroAlteracao, setErroAlteracao] = useState(null)
  // QR da diferença: pedido já pago online que vai ficar mais caro. Enquanto
  // ele não paga, a loja nem fica sabendo da mudança.
  const [pixAlteracao, setPixAlteracao] = useState(null)
  const [pixCopiado, setPixCopiado] = useState(false)
  const [pixConfirmado, setPixConfirmado] = useState(false)

  // Carrinho é chaveado pelo id REAL da loja (uuid) — bate com a limpeza do checkout.
  //
  // Em modo alteração a chave fica NULA de propósito: a sacola daqui é a do
  // pedido que ele está mudando, e gravá-la no aparelho apagaria a sacola de
  // compras normal dele — sairia daqui sem os itens que estava juntando.
  const cartKey = (loja?.id && !alterandoId) ? `sacola_${loja.id}` : null
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [optProduto, setOptProduto] = useState(null) // produto aberto no modal de complementos
  // Categoria aberta por inteiro (só no catálogo grande). null = tela inicial
  // com a prévia de cada uma. Fica aqui em cima porque a busca (mais abaixo)
  // precisa fechá-la.
  const [catAberta, setCatAberta] = useState(null)
  // Produto que veio no link do robô (?p=<id>). O robô responde "tem sim, custa
  // R$ X" e manda o link DAQUELE item: cair no catálogo inteiro faria o cliente
  // procurar de novo o que ele acabou de perguntar (mig 0312).
  const produtoDoLink = (() => {
    try { return new URLSearchParams(window.location.search).get('p') || null } catch { return null }
  })()
  const produtoDoLinkAberto = useRef(false)
  // Telefone que veio no link do WhatsApp (?t=). É ele que faz o checkout abrir
  // com nome, endereço e pino já preenchidos — sem isso o cliente que chegou
  // pela resposta automática ainda teria que digitar tudo.
  const telefoneDoLink = (() => {
    try {
      const t = new URLSearchParams(window.location.search).get('t')
      const d = String(t ?? '').replace(/\D/g, '')
      return d.length >= 10 ? d : null
    } catch { return null }
  })()
  // Cardapio que nao carregou inteiro NAO vira loja aberta pela metade (ver lerOuFalhar)
  const [erroCardapio, setErroCardapio] = useState(false)
  // Itens/sabores que saíram da sacola porque a loja pausou depois que o
  // cliente montou. Vira aviso na tela — não pode sumir calado.
  const [sacolaAjustada, setSacolaAjustada] = useState(null)
  // Aviso de encomenda (mig 0452): lanche e encomenda não vão no mesmo pedido.
  // Só existe em loja com a chave "Vendo sob encomenda" ligada.
  const [avisoEnc, setAvisoEnc] = useState('')
  const [tentativa, setTentativa] = useState(0)
  const drawerRef = useRef(null)
  const [filtroEstoqueBaixo, setFiltroEstoqueBaixo] = useState(false)
  const [busca, setBusca] = useState('')
  // Tema do cardápio (claro/escuro) — escolha do cliente, lembrada no navegador.
  // Claro é o padrão; quem quiser escuro clica na 🌙.
  const [tema, setTema] = useState(() => {
    try { return localStorage.getItem('dloja-tema') || 'claro' } catch { return 'claro' }
  })
  useEffect(() => { try { localStorage.setItem('dloja-tema', tema) } catch { /* ignora */ } }, [tema])

  // Chegou por `?ind=`? Guarda quem indicou (mig 0176). Roda na abertura porque
  // o cliente quase nunca compra na mesma visita: ele olha o cardápio, sai, e
  // volta depois direto — sem o parâmetro na URL.
  useEffect(() => { capturarIndicacao() }, [])

  // Sincroniza carrinho com localStorage (chave = id real da loja)
  useEffect(() => {
    if (!cartKey) return
    try {
      if (Object.keys(carrinho).length === 0) {
        localStorage.removeItem(cartKey)
      } else {
        localStorage.setItem(cartKey, JSON.stringify(carrinho))
      }
    } catch { /* localStorage indisponível */ }
  }, [carrinho, cartKey])

  // ── Rascunho da montagem ("monte sua quentinha" pela metade) ──────────────
  // A sacola já sobrevive a um recarregamento (fica no localStorage), mas o
  // produto que estava sendo MONTADO não: as escolhas moram só no modal. Quem
  // estava na metade da quentinha perdia tudo e recomeçava do zero.
  //
  // Aqui a montagem em andamento também fica guardada, e ao voltar o modal
  // reabre no mesmo produto com o que já tinha sido marcado.
  const draftKey = loja?.id ? `montagem_${loja.id}` : null
  const [rascunho, setRascunho] = useState(null)
  const rascunhoLido = useRef(false)

  // Troca de sabores de um item que já está na sacola: qual linha vai ser
  // substituída e como o modal abre marcado (ver trocarMontagem).
  const [refazendo, setRefazendo] = useState(null)
  const [preMarcado, setPreMarcado] = useState(null)

  const limparRascunho = useCallback(() => {
    setRascunho(null)
    try { if (draftKey) localStorage.removeItem(draftKey) } catch { /* ignora */ }
  }, [draftKey])

  useEffect(() => {
    if (rascunhoLido.current || !draftKey || produtos.length === 0) return
    rascunhoLido.current = true
    let salvo = null
    try { salvo = JSON.parse(localStorage.getItem(draftKey) || 'null') } catch { salvo = null }
    if (!salvo?.produtoId) return
    // Rascunho velho é lixo: quem volta horas depois quer começar limpo.
    if (Date.now() - (salvo.ts ?? 0) > 30 * 60 * 1000) {
      try { localStorage.removeItem(draftKey) } catch { /* ignora */ }
      return
    }
    const prod = produtos.find(p => String(p.id) === String(salvo.produtoId))
    if (!prod?.complementos?.length) return
    setRascunho({ produtoId: prod.id, sel: salvo.sel ?? {} })
    setOptProduto(prod)
  }, [produtos, draftKey])

  // ── Não recarregue por cima do pedido do cliente ──────────────────────────
  // O app se atualiza sozinho (main.jsx) e atualizar RECARREGA a página. No
  // gestor isso é um piscar; aqui é o cliente perdendo a sacola no meio da
  // escolha — e cliente que perde o pedido não refaz, desiste.
  //
  // Enquanto tem item na sacola ou o "monte seu produto" está aberto, a tela se
  // declara ocupada e a versão nova espera (entra sozinha depois, quando a
  // pessoa fechar tudo ou sair).
  //
  // A SACOLA não conta como ocupado. Ela vive no localStorage e sobrevive ao
  // recarregamento — e, como fica salva de uma visita pra outra, quem deixou um
  // item lá se declarava ocupado JÁ NO CARREGAMENTO, pra sempre: o celular
  // nunca mais pegava versão nova do cardápio. Foi o que fez uma cliente da CD
  // Bom ver o carrinho sem os sabores que tinha escolhido — a tela dela era de
  // meses atrás. O que segura de verdade é ter algo ABERTO na frente dela.
  useEffect(() => {
    window.__fwcOcupado = optProduto != null || drawerOpen
    return () => { window.__fwcOcupado = false }
  }, [optProduto, drawerOpen])

  // Após produtos carregarem, filtra itens do carrinho restaurado:
  // remove produtos que não existem mais e atualiza preços
  useEffect(() => {
    if (produtos.length === 0) return
    setCarrinho(prev => {
      const atualizado = {}
      for (const [key, item] of Object.entries(prev)) {
        const produtoAtual = produtos.find(p => String(p.id) === String(item.id ?? key))
        if (!produtoAtual) continue
        // Item obrigatório que entrou na sacola SEM escolha nenhuma não existe
        // de verdade — é sobra de um carregamento em que os complementos não
        // vieram. Deixar passar manda pra cozinha uma quentinha sem feijão nem
        // proteína, e ainda pelo preço base. Some da sacola.
        const exigeEscolha = (produtoAtual.complementos ?? []).some(g => Number(g.min ?? 0) > 0)
        if (exigeEscolha && !item.complementos?.length) continue
        // Combos (com complementos) mantêm o preço já calculado (base + adicionais)
        // Item simples: preço pela QUANTIDADE (atacado/promoção), não o cheio. Aqui
        // o preço era sempre reposto em `produtoAtual.preco`, e isso apagava o
        // desconto por quantidade de toda sacola guardada: 20 pacotes de gelo com
        // "5+ a R$ 2,50" apareciam a R$ 5,00 cada (CDBom, 20/10/2026).
        atualizado[key] = item.complementos?.length
          ? { key, ...item }
          : { key, ...reprecificarItemSalvo(item, produtoAtual), id: produtoAtual.id }
      }
      return atualizado
    })
  }, [produtos])

  useEffect(() => {
    async function load() {
      setErroCardapio(false)
      // Resolve a loja por slug (lojaonline.fwcinter.com/slug) ou por id (link antigo /loja/:id)
      let lojaQuery = supabase.from('empresas').select('*').eq('aceita_delivery', true)
      lojaQuery = slug ? lojaQuery.eq('slug', slug) : lojaQuery.eq('id', id)
      let { data: lojaData } = await lojaQuery.maybeSingle()

      // Link que a loja já teve e trocou. Ele continua no WhatsApp de mil
      // clientes, impresso, anunciado — não pode virar "loja não encontrada".
      if (!lojaData && slug) {
        const { data: antiga } = await supabase.from('empresas').select('*')
          .eq('aceita_delivery', true)
          .contains('slugs_antigos', [slug])
          .maybeSingle()
        lojaData = antiga ?? null
      }

      if (!lojaData) { setLoja(null); setLoading(false); return }

      // fetchAll pagina: loja de deposito passa de 4 mil itens e o PostgREST corta
      // em 1000 por request — sem isso a vitrine perdia produto sem avisar ninguem.
      const produtosData = await lerOuFalhar(() => fetchAll(() => supabase.from('produtos')
        .select('id, nome, descricao, preco:preco_venda, preco_promocional, faixas_preco, foto_url, categoria, ordem, disponivel_delivery, estoque_minimo, destaque, qtd_minima')
        .eq('empresa_id', lojaData.id)
        .eq('ativo', true)
        .eq('disponivel_delivery', true)
        // Cada produto escolhe se vende na Loja Online (mig 0384).
        .eq('vende_online', true)
        .order('categoria')
        // Ordem manual do dono dentro da categoria (mig 0201). nullsFirst:false
        // deixa quem nunca foi ordenado no fim, em ordem alfabetica.
        .order('ordem', { nullsFirst: false })
        .order('nome')
        .order('id')))

      // Complementos (ex.: "monte sua quentinha") — grupos + opções por produto
      let produtosFinal = produtosData ?? []
      if (produtosFinal.length) {
        // Complementos numa consulta só, filtrando pela EMPRESA através do grupo.
        // Antes era `.in(produto_id, ...)` de 300 em 300 ids: no depósito, com 4
        // mil itens, davam 15 idas ao servidor em fila — e todas voltavam vazias,
        // porque a loja não usa complemento nenhum.
        const vinc = await lerOuFalhar(() => fetchAll(() => supabase
          .from('produto_complemento_grupos')
          .select('produto_id, ordem, min_override, max_override, complemento_grupos!inner(id, nome, min, max, disponivel, regra_preco, modo_quantidade, permite_repetir, complemento_opcoes(id, nome, descricao, preco_adicional, ordem, disponivel))')
          .eq('complemento_grupos.empresa_id', lojaData.id)
          .order('produto_id')))

        // Sabor de pizza também é produto: puxa a descrição dele pra mostrar no que vai na pizza.
        // Pega TODOS os ativos (tem sabor que só existe dentro da pizza, sem aparecer no cardápio).
        // Só faz sentido se a loja TEM complemento — senão é varrer o catálogo inteiro à toa.
        let descData = null
        if (vinc.length) {
          const r = await fetchAll(() => supabase.from('produtos')
            .select('nome, categoria, descricao')
            .eq('empresa_id', lojaData.id)
            .eq('ativo', true)
            .order('id'))
          descData = r.data
        }
        const descricaoDaOpcao = criarBuscadorDescricao(descData)
        // Opção "opt-out" (Sem X / Não Quero): serve pra recusar a categoria.
        const soSemOpcao = nome => /^\s*sem\s|n[ãa]o\s*quero/i.test(String(nome || ''))
        const porProduto = {}
        for (const v of (vinc ?? [])) {
          const g = v.complemento_grupos
          if (!g || g.disponivel === false) continue // grupo pausado some da loja
          const opcoes = comDescricaoNasOpcoes(
            (g.complemento_opcoes ?? [])
              .filter(o => o.disponivel !== false)
              .sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0)),
            descricaoDaOpcao,
          )
          // Categoria que sobrou só com "Sem/Não Quero" (nenhuma opção real) não aparece.
          if (!opcoes.some(o => !soSemOpcao(o.nome))) continue
          ;(porProduto[v.produto_id] ??= []).push({
            id: g.id, nome: g.nome, min: v.min_override ?? g.min ?? 0, max: v.max_override ?? g.max ?? 1,
            regra_preco: g.regra_preco ?? 'somar', ordem: v.ordem ?? 0, opcoes,
            // Atacado (mig 0200): cliente diz QUANTO de cada opcao. O max_override
            // nao vale aqui — o sentido do modo e justamente nao ter teto.
            modo_quantidade: g.modo_quantidade === true,
            // Pode pôr a MESMA opção mais de uma vez (2x linguiça extra); o max
            // do grupo passa a contar unidades, não opções diferentes.
            permite_repetir: g.permite_repetir === true && g.modo_quantidade !== true,
          })
        }
        produtosFinal = produtosFinal.map(p => ({
          ...p,
          complementos: (porProduto[p.id] ?? []).sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0)),
        }))
      }

      // Ordem personalizada + horário de disponibilidade das categorias
      const { data: catData } = await supabase
        .from('categorias')
        .select('nome, ordem, hora_inicio, hora_fim, dias_semana, oculta_online, faixas_preco, sob_encomenda')
        .eq('empresa_id', lojaData.id)
      // Categoria "só no salão" (mig 0328): não vai pra Loja Online.
      const ocultas = new Set((catData ?? []).filter(c => c.oculta_online).map(c => c.nome))
      if (ocultas.size) produtosFinal = produtosFinal.filter(p => !ocultas.has(p.categoria))
      // Faixa de preço da categoria (mig 0329): o produto passa a carregar ela, e a
      // sacola soma a quantidade de tudo da categoria (ver o efeito abaixo).
      const faixasCat = mapaFaixasCategoria(catData)
      setCatsFaixa(faixasCat)
      if (faixasCat.size) produtosFinal = produtosFinal.map(p => comFaixaDaCategoria(p, faixasCat))
      // Encomenda (mig 0452): marca o produto que vende por data. Loja sem a
      // chave ligada não marca nada, e o cardápio segue idêntico.
      if (lojaData.encomenda_ativa) {
        const encCats = new Set((catData ?? []).filter(c => c.sob_encomenda).map(c => c.nome))
        if (encCats.size) produtosFinal = produtosFinal.map(p => (encCats.has(p.categoria) ? { ...p, sob_encomenda: true } : p))
      }
      const ordemMap = {}
      const horarioMap = {}
      const diasMap = {}
      for (const c of (catData ?? [])) {
        ordemMap[c.nome] = c.ordem ?? 999
        if (c.hora_inicio && c.hora_fim) horarioMap[c.nome] = { inicio: c.hora_inicio, fim: c.hora_fim }
        if (Array.isArray(c.dias_semana) && c.dias_semana.length > 0) diasMap[c.nome] = c.dias_semana
      }

      // Restaura carrinho salvo desta loja (chave = id real)
      let savedCart = {}
      try { savedCart = JSON.parse(localStorage.getItem(`sacola_${lojaData.id}`) || '{}') } catch { savedCart = {} }

      // A SACOLA GUARDADA É DE ONTEM. Ela vive no localStorage e sobrevive a
      // tudo — inclusive à loja pausar o sabor no dia seguinte. Foi assim que o
      // pedido #1033 da CDBom saiu com sete sabores que a loja não tinha desde
      // a véspera: a cliente montou a sacola com o cardápio de ontem, e ninguém
      // conferiu de novo na hora de mandar.
      //
      // Aqui a sacola é reconferida contra o cardápio que ACABOU de ser
      // carregado. O que não existe mais sai, e o cliente é avisado pelo nome —
      // some calado é pior: ele conta com o sabor e a decepção chega na porta.
      const tirados = []
      {
        const conferida = {}
        for (const [chave, item] of Object.entries(savedCart)) {
          const prod = produtosFinal.find(x => x.id === item.id)
          if (!prod) { tirados.push(item.nome); continue }   // produto saiu do cardápio
          // Categoria que só vende em certo dia/horário (ex.: "Promoção de Quarta"):
          // a sacola de ontem não vale hoje. Foi assim que o pedido #1497 da CDBom
          // saiu na quinta com o preço da quarta.
          if (prod.categoria && !categoriaAbertaAgora({
            dias_semana: diasMap[prod.categoria],
            hora_inicio: horarioMap[prod.categoria]?.inicio,
            hora_fim: horarioMap[prod.categoria]?.fim,
          })) { tirados.push(`${item.nome} (fora do dia ou horário)`); continue }

          const comps = Array.isArray(item.complementos) ? item.complementos : []
          // Item simples: entra com o preço de hoje, não com o de quando foi
          // posto na sacola (ver reprecificarItemSalvo).
          if (!comps.length) { conferida[chave] = reprecificarItemSalvo(item, prod); continue }

          // Nomes que a loja ainda oferece pra ESTE produto, agora.
          const disponiveis = new Set(
            (prod.complementos ?? []).flatMap(g => (g.opcoes ?? []).map(o => o.nome))
          )
          const ficam = comps.filter(c => disponiveis.has(c.nome))
          const saem  = comps.filter(c => !disponiveis.has(c.nome))
          if (!saem.length) { conferida[chave] = item; continue }

          for (const c of saem) tirados.push(`${c.nome} (${prod.nome})`)

          // No modo atacado a quantidade do item é a soma das opções: tirar um
          // sabor tem que baixar a quantidade junto, senão a comanda mente.
          const ehAtacado = comps.some(c => c?.absoluto)
          if (ehAtacado) {
            const novaQtd = ficam.reduce((soma, c) => soma + (Number(c.qtd) || 0), 0)
            if (novaQtd > 0) conferida[chave] = { ...item, complementos: ficam, quantidade: novaQtd }
          } else if (ficam.length) {
            conferida[chave] = { ...item, complementos: ficam }
          }
          // Sem nenhuma opção de pé, o item inteiro sai — um "monte o seu" sem
          // recheio nenhum não é pedido, é confusão pra cozinha.
        }
        savedCart = conferida
        if (tirados.length) {
          try { localStorage.setItem(`sacola_${lojaData.id}`, JSON.stringify(conferida)) } catch { /* ignora */ }
          setSacolaAjustada([...new Set(tirados)])
        }
      }

      // Tags de anúncio da loja (Google Ads / Pixel da Meta). Loja sem ID
      // configurado não carrega script de terceiro nenhum.
      iniciarTags(lojaData)
      // Degrau 1 do funil: abriu o cardápio. Uma vez por visita.
      marcarEtapa(lojaData.id, 'abriu')

      // Feriados/folgas da loja (mig 0142): sem isso a loja aparece aberta num
      // feriado em que ninguém vai atender e o cliente monta a sacola à toa.
      setExcecoes(await carregarExcecoes(supabase, lojaData.id))

      // Modo alteração: a sacola não vem do aparelho, vem do PEDIDO.
      //
      // Cada linha é remontada contra o cardápio de agora (preço-base, faixas,
      // promoção), igual à sacola guardada -- senão o cliente mexeria num
      // pedido com preço velho e a loja aceitaria um valor que não é o dela.
      if (alterandoId) {
        const { data: ped } = await supabase.from('pedidos_delivery')
          .select('id, numero_pedido, status, origem, itens, subtotal, total, taxa_entrega, empresa_id')
          .eq('id', alterandoId).maybeSingle()
        const podeAlterar = ped && ped.empresa_id === lojaData.id && ped.origem !== 'ifood'
          && ['aguardando', 'confirmado', 'em_preparo', 'pronto'].includes(ped.status)
        if (podeAlterar) {
          const doPedido = {}
          for (const it of (Array.isArray(ped.itens) ? ped.itens : [])) {
            const prod = produtosFinal.find(x => String(x.id) === String(it.produto_id))
            if (!prod) continue                       // saiu do cardápio: não volta
            const comps = Array.isArray(it.complementos) ? it.complementos : []
            // Montado usa a mesma chave do addCombo (produto + o que foi
            // escolhido), pra clicar de novo no mesmo combo somar em vez de
            // criar uma segunda linha igual.
            const chave = comps.length
              ? `${prod.id}::${comps.map(c => `${c.nome}x${c.qtd ?? 1}`).sort().join('-')}`
              : String(prod.id)
            const qtd = Number(it.quantidade) || 1
            doPedido[chave] = comps.length
              ? {
                  key: chave, id: prod.id, nome: prod.nome, foto_url: prod.foto_url,
                  quantidade: qtd, preco: Number(it.preco_unitario) || 0,
                  complementos: comps,
                }
              : {
                  key: chave, id: prod.id, nome: prod.nome, foto_url: prod.foto_url,
                  quantidade: qtd,
                  precoBase: Number(prod.preco), categoria: prod.categoria ?? null, faixas_preco: prod.faixas_preco ?? [],
                  preco_promocional: prod.preco_promocional ?? null,
                  preco: precoPorQuantidade(prod.preco, prod.faixas_preco, qtd, prod.preco_promocional),
                }
          }
          setPedidoAlterando(ped)
          savedCart = doPedido
        } else {
          setErroAlteracao(ped
            ? 'Este pedido não pode mais ser alterado.'
            : 'Pedido não encontrado.')
        }
      }

      setLoja(lojaData)
      setProdutos(produtosFinal)
      setCatOrdem(ordemMap)
      setCatHorario(horarioMap)
      setCatDias(diasMap)
      setCarrinho(savedCart)
      setLoading(false)
    }
    load().catch(() => {
      // Cardapio incompleto e pior que cardapio nenhum: melhor pedir pra
      // tentar de novo do que deixar montar uma sacola errada.
      setErroCardapio(true)
      setLoading(false)
    })
  }, [id, slug, tentativa, alterandoId])

  // Chegou pelo link do robô com o produto na URL: abre nele assim que o
  // cardápio termina de carregar. Uma vez só — se o cliente fechar a tela, não
  // insiste (mig 0312).
  // Sacola aberta de um dia pro outro (ou a promoção acabou de fechar): tira o que é de
  // categoria fora do dia/horário e avisa, a cada minuto. Em "alterar pedido" não mexe,
  // porque aquela sacola vem de um pedido que já foi aceito.
  useEffect(() => {
    if (pedidoAlterando || !produtos.length) return
    const fechada = nome => nome && !categoriaAbertaAgora({
      dias_semana: catDias[nome], hora_inicio: catHorario[nome]?.inicio, hora_fim: catHorario[nome]?.fim,
    })
    const categoriaDe = id => produtos.find(p => String(p.id) === String(id))?.categoria
    const conferir = () => {
      setCarrinho(prev => {
        const saem = Object.entries(prev).filter(([, it]) => fechada(categoriaDe(it.id)))
        if (!saem.length) return prev
        const novo = { ...prev }
        for (const [k] of saem) delete novo[k]
        setSacolaAjustada([...new Set(saem.map(([, it]) => `${it.nome} (fora do dia ou horário)`))])
        return novo
      })
    }
    conferir()
    const t = setInterval(conferir, 60000)
    return () => clearInterval(t)
  }, [produtos, catDias, catHorario, pedidoAlterando])

  // Veio do checkout pelo "Editar itens": abre a sacola direto, pra mexer no que
  // já montou sem procurar o ícone do carrinho.
  useEffect(() => {
    if (loading) return
    let abrir = false
    try {
      abrir = sessionStorage.getItem('dloja-abrir-sacola') === '1'
      sessionStorage.removeItem('dloja-abrir-sacola')
    } catch { /* sem sessionStorage: o cliente abre a sacola na mão */ }
    if (abrir) setDrawerOpen(true)
  }, [loading])

  useEffect(() => {
    if (!drawerOpen) return
    function onKey(e) {
      if (e.key === 'Escape') setDrawerOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [drawerOpen])

  // ── Encomenda (mig 0452) ─────────────────────────────────────────────────
  // Tudo daqui só age em loja com a chave "Vendo sob encomenda" ligada; nas
  // outras `encomendaLigada` é falso e as funções abaixo não mudam nada.
  const encomendaLigada = !!loja?.encomenda_ativa
  const prodDoItem = (item) => produtos.find(p => String(p.id) === String(item?.id))
  // Mínimo de unidades do produto (1 = sem mínimo).
  const minimoDoProduto = (prod) => (encomendaLigada ? Math.max(1, Number(prod?.qtd_minima) || 1) : 1)
  // Lanche e encomenda não vão no mesmo pedido: a encomenda tem data e entrada
  // pelo PIX, o lanche sai na hora. Avisa e não deixa misturar.
  function conflitoEncomenda(prod) {
    if (!encomendaLigada) return false
    const ja = Object.values(carrinho)
    if (!ja.length) return false
    const encNovo = prod?.sob_encomenda === true
    if (!ja.some(i => (prodDoItem(i)?.sob_encomenda === true) !== encNovo)) return false
    setAvisoEnc(encNovo
      ? 'Encomenda (bolos, doces, kits...) é pedida separada do lanche. Finalize o pedido da sua sacola e depois faça a encomenda.'
      : 'Sua sacola tem uma encomenda (bolos, doces, kits...). Ela é pedida separada do lanche: finalize a encomenda primeiro e depois peça o lanche.')
    return true
  }
  useEffect(() => {
    if (!avisoEnc) return
    const t = setTimeout(() => setAvisoEnc(''), 7000)
    return () => clearTimeout(t)
  }, [avisoEnc])

  // Produto simples (sem complementos) — chave = id do produto
  function addOne(prod) {
    if (conflitoEncomenda(prod)) return
    const key = String(prod.id)
    adicionarAoCarrinho(prod, prod.preco)
    // Degrau 2: botou na sacola. É o degrau que separa "não gostou do
    // cardápio" de "desistiu no frete" — e o único que não existia em
    // lugar nenhum, porque a sacola vive dentro do celular do cliente.
    marcarEtapa(loja?.id, 'sacola', prod.preco)
    setCarrinho(prev => {
      // Produto com mínimo (ex.: 20 trufas) entra já com o mínimo.
      const qtd = prev[key] ? prev[key].quantidade + 1 : minimoDoProduto(prod)
      return {
        ...prev,
        [key]: {
          key, id: prod.id, nome: prod.nome, foto_url: prod.foto_url, quantidade: qtd,
          // Guarda base e faixas pra o +/- do carrinho poder recalcular: passar
          // de 9 pra 10 tem que trocar o preco sozinho, senão o "a partir de 10"
          // vira promessa que a loja não cumpre.
          precoBase: Number(prod.preco), categoria: prod.categoria ?? null, faixas_preco: prod.faixas_preco ?? [],
          preco_promocional: prod.preco_promocional ?? null,
          preco: precoPorQuantidade(prod.preco, prod.faixas_preco, qtd, prod.preco_promocional),
        },
      }
    })
  }

  // Abrir a tela de complementos conta como "viu o produto" no funil da Meta
  function abrirProduto(prod) {
    if (conflitoEncomenda(prod)) return
    verProduto(prod)
    setOptProduto(prod)
  }

  // Produto com complementos — chave = id + opções escolhidas (combos distintos = linhas distintas)
  function addCombo(prod, selecoes, precoUnit, qtdItem = 1, observacao = '') {
    if (!refazendo && conflitoEncomenda(prod)) return
    // Produto com mínimo (ex.: 20 trufas) entra pelo menos com o mínimo. O
    // produto simples também passa por aqui (o modal da observação).
    qtdItem = Math.max(Number(qtdItem) || 1, minimoDoProduto(prod))
    // A chave leva a QUANTIDADE junto: sem isso "500 uva" e "100 uva" cairiam na
    // mesma linha do carrinho e uma apagaria a outra.
    const key = selecoes.length
      ? `${prod.id}::${selecoes.map(s => `${s.opcaoId}x${s.qtd ?? 1}`).sort().join('-')}`
      : String(prod.id)
    adicionarAoCarrinho(prod, precoUnit)
    marcarEtapa(loja?.id, 'sacola', precoUnit)
    setCarrinho(prev => {
      // Trocar os sabores de um item que já está na sacola SUBSTITUI a linha
      // antiga. Sem isso a montagem nova viraria uma segunda linha e o cliente
      // levaria (e pagaria) as duas.
      const base = { ...prev }
      const trocando = refazendo
      if (trocando) delete base[trocando]
      const jaTinha = trocando ? 0 : (base[key]?.quantidade ?? 0)
      return {
      ...base,
      [key]: {
        key, id: prod.id, nome: prod.nome, preco: precoUnit, foto_url: prod.foto_url,
        // grupoId/opcaoId ficam guardados pra sacola conseguir REABRIR a
        // montagem já marcada quando o cliente quiser trocar os sabores.
        complementos: selecoes.map(s => ({
          grupoId: s.grupoId, opcaoId: s.opcaoId,
          grupo: s.grupo, nome: s.nome, preco: s.preco, qtd: s.qtd ?? 1, absoluto: !!s.absoluto,
        })),
        // Combo já sai com o preço fechado da montagem (o unitário veio da faixa
        // certa lá dentro), então o +/- do carrinho repete a montagem inteira.
        quantidade: jaTinha + (Number(qtdItem) || 1),
        // "Sem cebola" dito na hora de escolher. O que ele escreveu agora vale;
        // se não escreveu nada, fica o que já tinha na linha (ele pode ter
        // digitado antes, lá na sacola).
        observacao: String(observacao ?? '').trim() || base[key]?.observacao || '',
      },
      }
    })
    setRefazendo(null)
    setOptProduto(null)
  }

  // Sacola: trocar os sabores de uma montagem. Reabre o mesmo produto já
  // marcado do jeito que está na sacola, e o que o cliente confirmar substitui
  // a linha antiga. É o caminho que faltava pra quem montou 10 e quer 15 —
  // antes o "+" só ficava apagado, sem dizer o que fazer.
  function trocarMontagem(item) {
    const prod = produtos.find(p => String(p.id) === String(item.id))
    if (!prod) return
    // Sacola salva antes dessa versão não tem os ids da montagem: nesse caso o
    // modal abre limpo, mas a troca continua valendo (a linha velha sai).
    const marcado = {}
    let temIds = (item.complementos ?? []).length > 0
    for (const c of item.complementos ?? []) {
      if (c?.grupoId == null || c?.opcaoId == null) { temIds = false; break }
      marcado[c.grupoId] = { ...(marcado[c.grupoId] ?? {}), [c.opcaoId]: Number(c.qtd) || 1 }
    }
    setRefazendo(item.key)
    setDrawerOpen(false)
    setPreMarcado(temIds ? marcado : null)
    // Direto no modal, sem passar pelo abrirProduto: editar o que já está na
    // sacola não é "viu o produto" e não deve contar de novo no funil da Meta.
    setOptProduto(prod)
  }

  // Item montado no atacado (o cliente disse 500 de um sabor e 100 de outro) não
  // aceita +/- solto: viraria 601 unidades com 600 distribuídas nos sabores, e a
  // comanda sairia mentindo. Pra mudar, ele remove e monta de novo.
  function qtdTravada(item) {
    return (item?.complementos ?? []).some(c => c?.absoluto)
  }

  // Repassa a quantidade nova pelo preço de atacado: sair de 9 pra 10 tem que
  // baixar o valor sozinho.
  function comPrecoDaFaixa(item, qtd) {
    if (item.precoBase == null) return { ...item, quantidade: qtd }
    return {
      ...item, quantidade: qtd,
      preco: precoPorQuantidade(item.precoBase, item.faixas_preco, qtd, item.preco_promocional),
    }
  }

  // Faixa da categoria: a quantidade que vale é a SOMA da categoria na sacola
  // (1 carne + 1 frango + 1 queijo = 3). Reprecifica toda vez que a sacola muda;
  // devolve o mesmo objeto quando nada muda, então não entra em laço.
  useEffect(() => {
    if (!catsFaixa.size) return
    setCarrinho(prev => {
      const simples = i => i?.precoBase != null && !(i.complementos?.length)
      const somas = somaPorCategoria(Object.values(prev).filter(simples), catsFaixa, i => i.quantidade)
      let mudou = false
      const next = {}
      for (const [k, i] of Object.entries(prev)) {
        if (simples(i) && catsFaixa.has(i.categoria)) {
          const preco = precoPorQuantidade(i.precoBase, catsFaixa.get(i.categoria), somas.get(i.categoria), i.preco_promocional)
          if (preco !== i.preco) { mudou = true; next[k] = { ...i, preco, faixas_preco: catsFaixa.get(i.categoria) }; continue }
        }
        next[k] = i
      }
      return mudou ? next : prev
    })
  }, [carrinho, catsFaixa])

  function incKey(key) {
    setCarrinho(prev => {
      const item = prev[key]
      if (!item || qtdTravada(item)) return prev
      return { ...prev, [key]: comPrecoDaFaixa(item, item.quantidade + 1) }
    })
  }

  // Quantidade digitada na SACOLA. Zero tira a linha, igual a apertar "−" até
  // o fim. Montagem de atacado não entra: a quantidade dela é a soma dos
  // sabores e mexer por fora faria a comanda mentir (ver qtdTravada).
  function definirQtdKey(key, n) {
    const qtd = Math.max(0, Math.floor(Number(n) || 0))
    setCarrinho(prev => {
      const item = prev[key]
      if (!item || qtdTravada(item)) return prev
      const next = { ...prev }
      if (qtd <= 0) delete next[key]
      else next[key] = comPrecoDaFaixa(item, Math.max(qtd, minimoDoProduto(prodDoItem(item))))
      return next
    })
  }

  // Quantidade digitada no CARD do produto (produto simples, sem montagem).
  // Vale também pra quem ainda não pôs nada na sacola: digitou 20, entra 20 —
  // e já com o preço da faixa, sem passar pelo preço de unidade.
  function definirQtdProduto(prod, n) {
    const key = String(prod.id)
    // Com mínimo (ex.: 20 trufas) a quantidade digitada nunca fica abaixo dele.
    const bruta = Math.max(0, Math.floor(Number(n) || 0))
    const qtd = bruta > 0 ? Math.max(bruta, minimoDoProduto(prod)) : 0
    if (qtd > 0 && !carrinho[key] && conflitoEncomenda(prod)) return
    setCarrinho(prev => {
      const next = { ...prev }
      if (qtd <= 0) { delete next[key]; return next }
      const atual = prev[key]
      if (atual) { next[key] = comPrecoDaFaixa(atual, qtd); return next }
      next[key] = {
        key, id: prod.id, nome: prod.nome, foto_url: prod.foto_url, quantidade: qtd,
        precoBase: Number(prod.preco), categoria: prod.categoria ?? null, faixas_preco: prod.faixas_preco ?? [],
        preco_promocional: prod.preco_promocional ?? null,
        preco: precoPorQuantidade(prod.preco, prod.faixas_preco, qtd, prod.preco_promocional),
      }
      return next
    })
  }

  function removeOne(key) {
    setCarrinho(prev => {
      const item = prev[key]
      if (!item) return prev
      const next = { ...prev }
      if (qtdTravada(item)) { delete next[key]; return next }   // só sai inteiro
      // Com mínimo (ex.: 20 trufas) não existe "19": passou do mínimo pra baixo, a linha sai.
      if (item.quantidade <= Math.max(1, minimoDoProduto(prodDoItem(item)))) delete next[key]
      else next[key] = comPrecoDaFaixa(item, item.quantidade - 1)
      return next
    })
  }

  function removeItem(key) {
    setCarrinho(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  // Recado do item ("sem cebola"). Fica na própria linha da sacola, então já
  // sobrevive ao recarregar (a sacola inteira vive no localStorage).
  function mudarObsKey(key, texto) {
    setCarrinho(prev => (prev[key]
      ? { ...prev, [key]: { ...prev[key], observacao: String(texto).slice(0, 140) } }
      : prev))
  }

  // "2 hambúrgueres iguais" são UMA linha e dividem o mesmo recado. Pra cada um
  // ter o seu, tira uma unidade da linha e faz dela uma linha própria (chave
  // única). Fora: montagem de atacado (a quantidade é a soma dos sabores) e item
  // com faixa de preço por quantidade (separar quebraria o preço de atacado).
  function podeSepararKey(item) {
    return item && item.quantidade > 1 && !qtdTravada(item) && !(item.faixas_preco?.length > 0)
  }
  function separarUmKey(key) {
    setCarrinho(prev => {
      const item = prev[key]
      if (!podeSepararKey(item)) return prev
      const nova = `${key}::s${Date.now()}${Math.floor(Math.random() * 1000)}`
      return {
        ...prev,
        [key]: comPrecoDaFaixa(item, item.quantidade - 1),
        [nova]: { ...item, key: nova, quantidade: 1, observacao: '' },
      }
    })
  }

  // Quantidade total de um produto somando todos os combos dele
  function qtdProduto(prodId) {
    return Object.values(carrinho)
      .filter(i => String(i.id) === String(prodId))
      .reduce((s, i) => s + i.quantidade, 0)
  }

  const itens = Object.values(carrinho)
  const totalItens = itens.reduce((s, i) => s + i.quantidade, 0)
  const subtotal = itens.reduce((s, i) => s + i.quantidade * Number(i.preco), 0)
  const taxaEntrega = loja ? Number(loja.taxa_entrega ?? 0) : 0
  // Loja que cobra por bairro ou por km só sabe a taxa depois do endereço (isso
  // é feito no checkout). Aqui no carrinho ela não tem número pra mostrar.
  const taxaPorEndereco =
    (Array.isArray(loja?.taxas_entrega_km) && loja.taxas_entrega_km.length > 0) ||
    (Array.isArray(loja?.taxas_entrega_bairro) && loja.taxas_entrega_bairro.length > 0)
  // Isto exigia `taxaEntrega === 0`. Só que loja com faixas PODE ter uma taxa
  // fixa guardada — o checkout a usa só de reserva, quando o cálculo por km não
  // fecha — e o carrinho mostrava essa reserva como se fosse o preço. Como ela é
  // sempre a mais baixa, o cliente ancorava barato e via a taxa subir ao digitar
  // o endereço (reclamado em 02/10: "aumenta e ele fica frustrado"). Tendo
  // faixa, a taxa é indefinida até o endereço, tenha ou não reserva cadastrada.
  const taxaIndefinida = taxaPorEndereco
  // Sem taxa conhecida o total é só o subtotal — o rodapé escreve "+ entrega"
  // ao lado. Somar a reserva aqui seria mostrar de novo o número errado.
  const total = subtotal + (taxaIndefinida ? 0 : taxaEntrega)

  // Relógio de meio em meio minuto. Sem ele a tela só descobria que a loja
  // fechou quando alguém recarregava a página: quem estava com o cardápio
  // aberto às 11h50 continuava com os botões liberados e fechava pedido às
  // 12h02, com a cozinha já fechada (aconteceu na CD Bom em 02/09/2026).
  const [tiqueRelogio, setTiqueRelogio] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setTiqueRelogio(t => t + 1), 30000)
    return () => clearInterval(id)
  }, [])

  // Loja aberta = dentro da grade semanal E sem pausa MANUAL.
  //
  // `delivery_ativo` desligado com motivo "horario" é o painel tendo fechado
  // sozinho no fim do expediente anterior — não é decisão de ninguém, e não
  // pode segurar a loja fechada quando o horário volta (o painel pode estar
  // desligado, ou noutro aparelho, e ninguém reabre).
  const pausaManual = !loja?.delivery_ativo && loja?.delivery_fechado_por !== 'horario'
  const lojaAberta = useMemo(() => !pausaManual && abertaAgora({
    grade: loja?.horarios_funcionamento, excecoes, fechaFeriado: !!loja?.feriados_fecha,
  // tiqueRelogio entra de propósito: é ele que faz a conta ser refeita sozinha.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [loja, excecoes, tiqueRelogio])
  // Loja de encomenda (mig 0452) FECHADA: o link só mostra o que se pode
  // encomendar. Lanche/pastel fora do horário é vitrine de coisa que ninguém
  // consegue pedir. Só vale com a chave ligada; nas outras lojas nada muda.
  // Dois botões no topo (Pedir agora / Encomendar para uma data): cada um mostra
  // só o seu grupo. Loja fechada vai direto pra encomenda. A última escolha do
  // cliente fica guardada neste aparelho, só como conveniência.
  const chaveModoEnc = 'dloja_modo_enc_' + (loja?.id ?? '')
  const [modoEncEscolhido, setModoEncEscolhido] = useState(null)
  useEffect(() => {
    if (!loja?.id) return
    try {
      const v = localStorage.getItem(chaveModoEnc)
      if (v === 'agora' || v === 'encomenda') setModoEncEscolhido(v)
    } catch { /* sem armazenamento: segue o padrão */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loja?.id])
  // Primeira visita (nada escolhido ainda): os dois botões vêm GRANDES e em
  // destaque e o cardápio fica vazio de propósito — o cliente precisa escolher
  // um pra ver os produtos. Depois de escolher, os botões encolhem. A busca
  // por nome continua achando tudo.
  const semModoEnc = encomendaLigada && !modoEncEscolhido
  const modoEnc = semModoEnc ? null : (!lojaAberta ? 'encomenda' : modoEncEscolhido)
  const escolherModoEnc = (m) => {
    setModoEncEscolhido(m)
    setCatAberta(null)
    try { localStorage.setItem(chaveModoEnc, m) } catch { /* ok */ }
  }
  const buscandoEnc = busca.trim() !== ''
  const foraDoHorarioSoEnc = encomendaLigada && modoEnc === 'encomenda'
  const soLanche = encomendaLigada && modoEnc === 'agora'
  const cardapioVazioEnc = semModoEnc && !buscandoEnc
  const produtosFiltrados = useMemo(() => (filtroEstoqueBaixo
    ? produtos.filter(p => p.estoque != null && p.estoque_minimo != null && p.estoque <= p.estoque_minimo)
    : produtos)
    .filter(p => !foraDoHorarioSoEnc || p.sob_encomenda === true)
    .filter(p => !soLanche || p.sob_encomenda !== true)
    .filter(() => !cardapioVazioEnc),
  [produtos, filtroEstoqueBaixo, foraDoHorarioSoEnc, soLanche, cardapioVazioEnc])

  // Agrupa por categoria UMA vez. Antes cada categoria varria a lista inteira
  // (`filter` dentro do `map`): no depósito eram 19 categorias × 4 mil itens =
  // 80 mil voltas a cada toque no + de um produto.
  const porCategoria = useMemo(() => {
    const m = new Map()
    for (const p of produtosFiltrados) {
      const k = p.categoria || '__sem__'
      const lista = m.get(k)
      if (lista) lista.push(p)
      else m.set(k, [p])
    }
    return m
  }, [produtosFiltrados])

  // Produtos com a estrela da loja (mig 0258), na ordem do cardápio.
  const destaquesTodos = useMemo(() => produtosFiltrados.filter(p => p.destaque), [produtosFiltrados])

  // Categoria dentro do horário de venda? (sem horário = sempre). Usa horário de Brasília
  // (America/Fortaleza) pra não depender do fuso do aparelho do cliente. Trata janela
  // que vira a noite (fim < inicio, ex.: 22:00-02:00).
  // A regra (dia da semana da mig 0220 + janela que pode virar a noite) mora em
  // lib/horarioCategoria. Aqui só traduz os mapas desta tela pro formato dela —
  // Mesa e Salão chamam a MESMA função, e preço diferente entre a mesa e o
  // cardápio é briga no balcão.
  const catDisponivelAgora = (nome) => categoriaAbertaAgora({
    dias_semana: catDias[nome],
    hora_inicio: catHorario[nome]?.inicio,
    hora_fim: catHorario[nome]?.fim,
  })

  const categorias = [...porCategoria.keys()].filter(c => c !== '__sem__')
    .filter(cat => catDisponivelAgora(cat))
    .sort((a, b) => {
      const oa = catOrdem[a] ?? 999
      const ob = catOrdem[b] ?? 999
      if (oa !== ob) return oa - ob
      return a.localeCompare(b)
    })
  const semCategoria = porCategoria.get('__sem__') ?? []
  // A faixa respeita o horário da categoria: produto de categoria fechada agora
  // não aparece nem lá em cima (senão o cliente pede e a loja não pode vender).
  // E segue a ORDEM DO CARDÁPIO (a das categorias, depois a do produto nela) —
  // a lista chega do banco por nome de categoria, e aí "Cremes" passava na
  // frente de "Picolés" mesmo com Picolés em 5º e Cremes em 31º no cardápio.
  const destaques = destaquesTodos
    .filter(p => !p.categoria || catDisponivelAgora(p.categoria))
    .sort((a, b) => ((catOrdem[a.categoria] ?? 999) - (catOrdem[b.categoria] ?? 999))
      || ((a.ordem ?? 9999) - (b.ordem ?? 9999))
      || String(a.nome).localeCompare(String(b.nome)))

  // Banners de promoção (mig 0270): só os de produto que está à venda agora —
  // banner de item pausado levaria o cliente pra lugar nenhum.
  const bannersVisiveis = useMemo(() => banners.filter(b =>
    !b.produto_id || produtos.some(p => String(p.id) === String(b.produto_id))), [banners, produtos])

  // Leva o cliente ATÉ o produto: tela de montar quando tem sabor/complemento,
  // senão rola até o card e pisca. Serve pro banner e pro link que o robô
  // manda ("…?p=<id>") quando responde "tem sim, custa tanto" (mig 0312).
  //
  // `abrirSempre` é o caminho do link do robô: ele perguntou por UM item e
  // clicou no link DAQUELE item, então a tela do produto já vem aberta — rolar
  // até o card e deixar ele clicar de novo é um passo a mais à toa.
  function irParaProduto(p, abrirSempre = false) {
    // Produto de encomenda pedido por link/atalho: troca pro grupo certo.
    if (encomendaLigada && (p?.sob_encomenda === true || !modoEncEscolhido)) {
      setModoEncEscolhido(p?.sob_encomenda === true ? 'encomenda' : 'agora')
    }
    if (!p) return
    // Rola até o card antes de abrir: quando o cliente fechar a tela, ele cai
    // no produto dentro do cardápio e não lá no topo.
    const cards = document.querySelectorAll(`[data-prod-id="${p.id}"]`)
    const alvo = cards[cards.length - 1]
    if (abrirSempre) {
      alvo?.scrollIntoView({ block: 'center' })
      abrirProduto(p)
      return
    }
    if (p.complementos?.length) { abrirProduto(p); return }
    // Sem complementos não tem tela de escolha: leva até o card do produto
    // (o da categoria, que é o último na página) e pisca ele.
    if (!alvo) return
    alvo.scrollIntoView({ behavior: 'smooth', block: 'center' })
    alvo.classList.add('dloja-prod-card--piscar')
    setTimeout(() => alvo.classList.remove('dloja-prod-card--piscar'), 1800)
  }

  function abrirBanner(b) {
    irParaProduto(produtos.find(x => String(x.id) === String(b.produto_id)))
  }

  // Chegou pelo link do robô com o produto na URL: abre nele assim que o
  // cardápio termina de carregar. Uma vez só — se o cliente fechar a tela, não
  // insiste (mig 0312).
  useEffect(() => {
    if (produtoDoLinkAberto.current || !produtoDoLink || !produtos.length) return
    produtoDoLinkAberto.current = true
    const p = produtos.find(x => String(x.id) === String(produtoDoLink))
    // Produto que saiu do ar entre a pergunta e o clique: o cliente cai no
    // catálogo normal em vez de numa tela vazia.
    if (p) setTimeout(() => irParaProduto(p, true), 300)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [produtos, produtoDoLink])

  const todasCats = semCategoria.length > 0 ? [...categorias, '__sem__'] : categorias
  // Mercado/depósito (4.278 itens no maior) abre em prévia; restaurante (o mais
  // gordo tem 218) segue mostrando tudo. O corte é automático — a loja não
  // precisa configurar nada.
  const catalogoGrande = produtos.length > CATALOGO_GRANDE

  // Cardápio grande não pode nascer inteiro no DOM. Monta as primeiras seções e
  // acrescenta conforme o cliente rola. Cardápio pequeno cabe todo no primeiro
  // lote e ninguém vê diferença.
  const SECOES_POR_VEZ = 4
  const [secoesMontadas, setSecoesMontadas] = useState(SECOES_POR_VEZ)
  useEffect(() => { setSecoesMontadas(SECOES_POR_VEZ) }, [produtosFiltrados])
  const fimDasSecoesRef = useRef(null)
  useEffect(() => {
    if (secoesMontadas >= todasCats.length) return
    const el = fimDasSecoesRef.current
    if (!el) return
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) setSecoesMontadas(n => Math.min(n + SECOES_POR_VEZ, todasCats.length))
    }, { rootMargin: '800px' })
    io.observe(el)
    return () => io.disconnect()
  }, [secoesMontadas, todasCats.length])
  const catsVisiveis = todasCats.slice(0, secoesMontadas)

  // Busca por nome do produto (filtra tudo, ignorando a divisão por categoria).
  // Sem acento dos dois lados: ninguém digita "Camarão" no celular, digita
  // "camarao" — e antes disso não achava nada e o cliente ia embora.
  const buscaTrim = semAcento(busca)
  // Buscar sai da categoria aberta: o resultado varre o cardápio inteiro, e
  // deixar a categoria aberta por baixo esconderia o que ele achou.
  useEffect(() => { if (buscaTrim) setCatAberta(null) }, [buscaTrim])

  const resultadosBusca = buscaTrim
    ? produtosFiltrados.filter(p =>
        (!p.categoria || catDisponivelAgora(p.categoria)) &&
        (semAcento(p.nome).includes(buscaTrim) ||
         semAcento(p.descricao).includes(buscaTrim)))
    : null

  // Por que fechou (feriado, folga) — vira o texto do aviso pro cliente.
  const motivoFechada = comoFicaNoDia(hojeBR(), {
    grade: loja?.horarios_funcionamento, excecoes, fechaFeriado: !!loja?.feriados_fecha,
  }).motivo
  // E QUANDO VOLTA. Sem isso a faixa dizia só "Loja fechada no momento", e quem
  // olhava o cardápio fora do horário três dias seguidos achava que a loja tinha
  // fechado as portas (Agv Grill, 05/11/2026). Pausa na mão não promete horário:
  // ali nem a loja sabe quando volta.
  const voltaAbrir = useMemo(
    () => (pausaManual ? '' : proximaAbertura({
      grade: loja?.horarios_funcionamento, excecoes, fechaFeriado: !!loja?.feriados_fecha,
    })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loja, excecoes, pausaManual, tiqueRelogio],
  )
  // Loja com agendamento ligado (mig 0222) monta sacola mesmo fechada: quem
  // quer almoçar 11h decide isso às 8h, e às 8h a loja está fechada. A escolha
  // do dia e da hora acontece no checkout, onde a grade da loja é consultada.
  const agendamentoLigado = !!loja?.agendamento_ativo
  const podePedir = lojaAberta || agendamentoLigado
  // Sacola só de encomenda (mig 0452) fecha mesmo com a loja fechada: a data é
  // escolhida no checkout, e quem encomenda um bolo não depende do balcão aberto.
  const sacolaSoEnc = encomendaLigada && itens.length > 0
    && itens.every(i => prodDoItem(i)?.sob_encomenda === true)
  const podeFinalizar = podePedir || sacolaSoEnc

  // Define categoria ativa inicial
  useEffect(() => {
    if (todasCats.length > 0 && !catAtiva) setCatAtiva(todasCats[0])
  }, [todasCats.join(',')])

  // Reset categoria ativa quando filtro muda
  useEffect(() => {
    if (todasCats.length > 0) setCatAtiva(todasCats[0])
  }, [filtroEstoqueBaixo])

  // IntersectionObserver: atualiza categoria ativa ao scrollar
  useEffect(() => {
    if (todasCats.length === 0) return
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting) setCatAtiva(entry.target.dataset.cat)
        })
      },
      { rootMargin: '-100px 0px -55% 0px', threshold: 0 }
    )
    todasCats.forEach(cat => {
      const el = catRefs.current[cat]
      if (el) observer.observe(el)
    })
    return () => observer.disconnect()
    // secoesMontadas entra aqui pra observar também as seções que acabaram de nascer.
  }, [todasCats.join(','), secoesMontadas])

  function irAteCategoria(cat) {
    const el = catRefs.current[cat]
    if (el) {
      const offset = 130
      const top = el.getBoundingClientRect().top + window.scrollY - offset
      window.scrollTo({ top, behavior: 'smooth' })
    }
    // Scroll do nav para manter botão ativo visível
    if (navRef.current) {
      const btn = navRef.current.querySelector(`[data-nav="${cat}"]`)
      btn?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
    }
  }

  function scrollToCategoria(cat) {
    setCatAtiva(cat)
    // Categoria lá de baixo que ainda não nasceu: monta até ela e só então rola,
    // senão o botão do menu não levava a lugar nenhum.
    const i = todasCats.indexOf(cat)
    if (i >= 0 && i >= secoesMontadas) {
      setSecoesMontadas(i + 1)
      requestAnimationFrame(() => requestAnimationFrame(() => irAteCategoria(cat)))
      return
    }
    irAteCategoria(cat)
  }

  // Manda a alteração pra loja AUTORIZAR — não muda o pedido aqui.
  //
  // Quem decide se dá tempo é a pessoa no balcão: o status mente (a loja
  // raramente marca "saiu pra entrega" na hora), então "em preparo" não prova
  // que a moto ainda está lá.
  //
  // A taxa de entrega NÃO entra de novo: é a mesma viagem. Cobrar duas vezes
  // por ter esquecido a Coca é o jeito mais rápido de o cliente nunca mais usar.
  async function pedirAlteracao() {
    if (!pedidoAlterando || enviandoAlteracao) return
    setEnviandoAlteracao(true); setErroAlteracao(null)
    const taxaOriginal = Number(pedidoAlterando.taxa_entrega) || 0
    const { data, error } = await supabase.rpc('solicitar_alteracao_pedido', {
      p_pedido_id: pedidoAlterando.id,
      p_itens: itens.map(i => ({
        produto_id: i.id,
        nome: i.nome,
        quantidade: i.quantidade,
        preco_unitario: Number(i.preco),
        subtotal: Number(i.preco) * Number(i.quantidade),
        complementos: i.complementos ?? [],
      })),
      p_subtotal: Number(subtotal.toFixed(2)),
      p_total: Number((subtotal + taxaOriginal).toFixed(2)),
    })
    if (error) {
      setEnviandoAlteracao(false)
      setErroAlteracao(error.message || 'Não deu pra enviar. Tente de novo.')
      return
    }

    // Pedido já pago online e o valor SUBIU: ele paga a diferença agora, e só
    // com o dinheiro na conta a loja passa a ver a mudança. Enquanto isso a
    // alteração existe mas é invisível pra ela.
    const res = Array.isArray(data) ? data[0] : data
    if (res?.situacao === 'aguardando_pagamento') {
      const { data: pix, error: errPix } = await supabase.functions.invoke('alteracao-pix', {
        body: { alteracao_id: res.alteracao_id },
      })
      setEnviandoAlteracao(false)
      if (errPix || !pix?.ok) {
        setErroAlteracao(pix?.erro || 'Não consegui gerar o PIX da diferença. Tente de novo.')
        return
      }
      setPixAlteracao({ ...pix, valor: Number(res.a_pagar), alteracaoId: res.alteracao_id })
      return
    }

    setEnviandoAlteracao(false)
    setDrawerOpen(false)
    navigate(`/pedido/${pedidoAlterando.id}?alteracao=enviada`)
  }

  // O PIX caiu? A tela tem que virar SOZINHA.
  //
  // Perguntar "já paguei" pro cliente é jogar pra ele uma conta que o sistema
  // sabe fazer: quem confirma pagamento é o Mercado Pago, não a palavra dele.
  //
  // Tempo real + uma conferida a cada 4s. O tempo real resolve em quase todos
  // os casos; a conferida cobre o celular que dormiu no meio do pagamento e
  // perdeu o evento — e é justamente aí que o cliente fica olhando a tela.
  useEffect(() => {
    if (!pixAlteracao?.alteracaoId || pixConfirmado) return
    const alvo = pixAlteracao.alteracaoId
    let vivo = true

    const conferir = async () => {
      const { data } = await supabase.from('pedido_alteracoes')
        .select('status').eq('id', alvo).maybeSingle()
      if (vivo && data && data.status !== 'aguardando_pagamento') setPixConfirmado(true)
    }

    const canal = supabase
      .channel(`pix-alteracao-${alvo}`)
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'pedido_alteracoes', filter: `id=eq.${alvo}` },
        payload => { if (payload.new?.status !== 'aguardando_pagamento') setPixConfirmado(true) })
      .subscribe()

    const t = setInterval(conferir, 4000)
    return () => { vivo = false; clearInterval(t); supabase.removeChannel(canal) }
  }, [pixAlteracao, pixConfirmado])

  function handleFinalizar() {
    setDrawerOpen(false)
    navigate('/checkout', {
      state: {
        empresaId: loja.id,
        empresaNome: loja.nome,
        itens: itens.map(i => ({
          id: i.id,
          key: i.key,
          nome: i.nome,
          quantidade: i.quantidade,
          preco: Number(i.preco),
          complementos: i.complementos ?? [],
          observacao: (i.observacao ?? '').trim(),
        })),
        subtotal,
        taxaEntrega,
        // Fechada = o checkout já abre no modo agendar (não tem "pra agora").
        lojaAberta,
        // Sacola só de encomenda: o checkout pede a data e a entrada pelo PIX.
        encomenda: sacolaSoEnc,
        telefone: telefoneDoLink,
      },
    })
  }

  if (loading) {
    return (
      <div className="dloja-loading">
        <div className="dloja-spinner" />
        <p>Carregando cardápio...</p>
      </div>
    )
  }

  if (erroCardapio) {
    return (
      <div className="dloja-loading">
        <p style={{ color: '#94a3b8', textAlign: 'center', maxWidth: 320 }}>
          Não deu pra carregar o cardápio inteiro. Confira a internet e tente de novo.
        </p>
        <button className="dloja-back-btn" onClick={() => { setLoading(true); setTentativa(t => t + 1) }}>
          Tentar de novo
        </button>
      </div>
    )
  }

  if (!loja) {
    return (
      <div className="dloja-loading">
        <p style={{ color: '#94a3b8' }}>Loja não encontrada.</p>
        <button className="dloja-back-btn" onClick={() => navigate('/lojas')}>
          <IconArrowLeft /> Voltar
        </button>
      </div>
    )
  }

  return (
    <div className="dloja-root" data-tema={tema}>
      <header className="dloja-header">
        {/* Banner da loja — sem imagem de capa vira uma barra simples (--vazio),
            e o logo/nome descem pra baixo dela em vez de sobrepor. */}
        <div
          className={`dloja-banner${loja.banner_url ? '' : ' dloja-banner--vazio'}`}
          style={loja.banner_url ? { backgroundImage: `url(${loja.banner_url})` } : undefined}
        >
          <button className="dloja-banner-btn dloja-banner-back" onClick={() => navigate(-1)} aria-label="Voltar">
            <IconArrowLeft />
          </button>
          {/* Alterna claro/escuro. Fica ao lado do carrinho (desloca com .com-cart). */}
          <button
            className={`dloja-banner-btn dloja-banner-tema${totalItens > 0 ? ' com-cart' : ''}`}
            onClick={() => setTema(t => (t === 'escuro' ? 'claro' : 'escuro'))}
            aria-label="Alternar tema claro ou escuro"
            title={tema === 'escuro' ? 'Mudar para claro' : 'Mudar para escuro'}
          >
            {tema === 'escuro' ? '☀️' : '🌙'}
          </button>
          {totalItens > 0 && (
            <button className="dloja-banner-btn dloja-banner-cart" onClick={() => setDrawerOpen(true)} aria-label="Abrir carrinho">
              <IconCart />
              <span className="dloja-cart-count">{totalItens}</span>
            </button>
          )}
        </div>

        {/* Logo + nome da loja */}
        <div className="dloja-store-head">
          <div className="dloja-store-logo">
            {loja.logo_url
              ? <img src={loja.logo_url} alt={loja.nome} />
              : <span>{(loja.nome ?? 'F').trim().charAt(0).toUpperCase()}</span>}
          </div>
          <div className="dloja-store-info">
            <span className="dloja-store-nome">{loja.nome}</span>
            <span className={`dloja-status-badge ${lojaAberta ? 'dloja-status--open' : 'dloja-status--closed'}`}>
              {lojaAberta ? 'Aberto' : 'Fechado'}
            </span>
          </div>
          <button
            type="button"
            onClick={() => navigate(`/meus-pedidos?loja=${loja.id}`)}
            className="dloja-orders-btn"
            style={{
              marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6,
              borderRadius: 10, padding: '8px 12px', cursor: 'pointer',
              fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap',
            }}
          >
            🧾 Meus pedidos
          </button>
        </div>
      </header>

      {/* ── Busca flutuante (fixa no topo ao rolar) ── */}
      <div className="dloja-searchbar" style={{
        position: 'sticky', top: 0, zIndex: 30,
        padding: '10px 12px', paddingTop: 'calc(10px + env(safe-area-inset-top, 0px))', borderBottom: '1px solid var(--dl-border)',
      }}>
        <div style={{ position: 'relative', maxWidth: 720, margin: '0 auto' }}>
          <span style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--dl-text-muted)', pointerEvents: 'none' }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
          </span>
          <input
            type="search"
            value={busca}
            onChange={e => setBusca(e.target.value)}
            placeholder="Buscar produto..."
            className="dloja-search-input"
            style={{
              width: '100%', boxSizing: 'border-box', padding: '11px 38px', borderRadius: 12,
              color: 'var(--dl-text)', fontSize: 15, outline: 'none',
            }}
          />
          {busca && (
            <button type="button" onClick={() => setBusca('')} aria-label="Limpar busca"
              style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--dl-text-muted)', cursor: 'pointer', padding: 4, display: 'flex' }}>
              <IconX />
            </button>
          )}
        </div>
      </div>

      {encomendaLigada && (
        <div className={'dloja-modo-enc' + (semModoEnc ? ' dloja-modo-enc--grande' : '')}>
          {semModoEnc && <div className="dloja-modo-enc-chamada">👇 Como você quer pedir?</div>}
          <div className="dloja-modo-enc-linha" role="tablist" aria-label="Tipo de pedido">
            <button type="button" role="tab" aria-selected={modoEnc === 'agora'}
              className={'dloja-modo-enc-btn' + (modoEnc === 'agora' ? ' ativo' : '')}
              disabled={!lojaAberta}
              onClick={() => escolherModoEnc('agora')}>
              <span className="dloja-modo-enc-titulo">🛵 Pedir agora</span>
              <small>{lojaAberta ? 'Lanches e bebidas' : 'Fechado no momento'}</small>
            </button>
            <button type="button" role="tab" aria-selected={modoEnc === 'encomenda'}
              className={'dloja-modo-enc-btn' + (modoEnc === 'encomenda' ? ' ativo' : '')}
              onClick={() => escolherModoEnc('encomenda')}>
              <span className="dloja-modo-enc-titulo">🎂 Encomendar</span>
              <small>Bolos, doces e kits para uma data</small>
            </button>
          </div>
        </div>
      )}

      {/* ── Barra de categorias (some durante a busca) ── */}
      {!buscaTrim && !cardapioVazioEnc && (
      <nav className="dloja-cat-nav" ref={navRef} aria-label="Categorias">
        <div className="dloja-cat-nav-inner">
          {categorias.map(cat => (
            <button
              key={cat}
              data-nav={cat}
              className={`dloja-cat-nav-btn${catAtiva === cat ? ' ativo' : ''}`}
              onClick={() => scrollToCategoria(cat)}
            >
              {cat}
            </button>
          ))}
          {semCategoria.length > 0 && (
            <button
              data-nav="__sem__"
              className={`dloja-cat-nav-btn${catAtiva === '__sem__' ? ' ativo' : ''}`}
              onClick={() => scrollToCategoria('__sem__')}
            >
              Outros
            </button>
          )}
        </div>
      </nav>
      )}

      {!lojaAberta && (
        <div className="dloja-closed-banner">
          <strong>Loja fechada{motivoFechada ? ` · ${motivoFechada}` : ' no momento'}</strong>
          {voltaAbrir ? ` — abre ${voltaAbrir}.` : ''}
          {agendamentoLigado
            ? ' Dá pra montar seu pedido agora e agendar pra quando a loja abrir. 🗓️'
            : ' Você pode ver o cardápio, mas não é possível fazer pedidos.'}
          {encomendaLigada && ' Por enquanto, só as encomendas (bolos, doces, kits) — elas podem ser feitas a qualquer hora. 🎂'}
        </div>
      )}

      {/* Lanche e encomenda não se misturam (mig 0452). Fixo no alto: o aviso
          nasce de um toque no "+", e o cliente pode estar no meio da página. */}
      {avisoEnc && (
        <div role="alert" onClick={() => setAvisoEnc('')} style={{
          position: 'fixed', top: 12, left: 12, right: 12, zIndex: 3300, maxWidth: 520, margin: '0 auto',
          padding: '12px 14px', borderRadius: 12, background: '#1f1235', color: '#fff',
          border: '1px solid rgba(167,139,250,.7)', boxShadow: '0 10px 30px rgba(0,0,0,.35)',
          fontSize: 14, lineHeight: 1.45, cursor: 'pointer',
        }}>
          {avisoEnc}
        </div>
      )}

      <main className="dloja-main">
        {/* Modo alteração: precisa ficar gritado o tempo todo. Sem isto o
            cliente acha que está montando um pedido NOVO e leva um susto
            quando o total aparece com o que ele já tinha pedido dentro. */}
        {pedidoAlterando && (
          <div style={{
            margin: '0 0 14px', padding: '12px 14px', borderRadius: 12,
            background: 'rgba(124,58,237,.12)', border: '1px solid rgba(124,58,237,.55)',
            display: 'flex', gap: 10, alignItems: 'flex-start',
          }}>
            <span style={{ fontSize: 18, lineHeight: 1 }}>✏️</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 3 }}>
                Você está mudando o pedido #{pedidoAlterando.numero_pedido}
              </div>
              <div style={{ fontSize: 12.5, lineHeight: 1.5, opacity: .9 }}>
                O que você já pediu está na sacola. Tire, mude a quantidade ou
                junte mais coisa — e no fim <strong>a loja precisa confirmar</strong>,
                porque o pedido pode já estar sendo preparado.
              </div>
            </div>
            <button type="button" onClick={() => navigate(`/pedido/${pedidoAlterando.id}`)}
              aria-label="Sair da alteração"
              style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 20, lineHeight: 1, opacity: .6 }}>
              ×
            </button>
          </div>
        )}

        {/* Entrou com ?alterar= mas o pedido não aceita mais mudança. */}
        {!pedidoAlterando && erroAlteracao && (
          <div style={{
            margin: '0 0 14px', padding: '12px 14px', borderRadius: 12,
            background: 'rgba(239,68,68,.12)', border: '1px solid rgba(239,68,68,.5)',
            fontSize: 13, lineHeight: 1.5,
          }}>
            {erroAlteracao} Você pode fazer um pedido novo por aqui.
          </div>
        )}

        {/* A sacola era de ontem e a loja pausou alguma coisa desde então.
            Sumir calado é o pior dos mundos: o cliente conta com o sabor e a
            decepção só chega na porta da casa dele. */}
        {sacolaAjustada?.length > 0 && (
          <div style={{
            margin: '0 0 14px', padding: '12px 14px', borderRadius: 12,
            background: 'rgba(234,179,8,.12)', border: '1px solid rgba(234,179,8,.5)',
            display: 'flex', gap: 10, alignItems: 'flex-start',
          }}>
            <span style={{ fontSize: 18, lineHeight: 1 }}>⚠️</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 3 }}>
                A loja pausou {sacolaAjustada.length === 1 ? 'um item' : 'alguns itens'} desde a última vez que você esteve aqui
              </div>
              <div style={{ fontSize: 12.5, lineHeight: 1.5, opacity: .9 }}>
                Tirei da sua sacola: <strong>{sacolaAjustada.join(', ')}</strong>.
                {' '}Escolha outro no cardápio, se quiser.
              </div>
            </div>
            <button type="button" onClick={() => setSacolaAjustada(null)} aria-label="Fechar aviso"
              style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 20, lineHeight: 1, opacity: .6 }}>
              ×
            </button>
          </div>
        )}

        {resultadosBusca ? (
          resultadosBusca.length === 0 ? (
            <div className="dloja-empty">
              <IconImage />
              <p>Nenhum produto encontrado para “{busca.trim()}”.</p>
            </div>
          ) : (
            <SecaoProdutos
              titulo={`Resultados (${resultadosBusca.length})`}
              produtos={resultadosBusca}
              qtdProduto={qtdProduto}
              lojaAberta={podePedir}
              abrirProduto={abrirProduto}
              addOne={addOne}
              removeOne={removeOne}
              definirQtdProduto={definirQtdProduto}
            />
          )
        ) : categorias.length === 0 && semCategoria.length === 0 ? (
          <div className="dloja-empty">
            <IconImage />
            <p>{cardapioVazioEnc ? '👆 Escolha uma das opções acima para ver o cardápio.' : filtroEstoqueBaixo ? 'Nenhum produto com estoque baixo.' : 'Nenhum produto disponível para delivery.'}</p>
            {filtroEstoqueBaixo && (
              <button className="dloja-cat-nav-btn" style={{ marginTop: 12 }} onClick={() => setFiltroEstoqueBaixo(false)}>
                Ver todos
              </button>
            )}
          </div>
        ) : (
          catAberta ? (
            /* Categoria inteira, aberta pelo "Ver mais". Começa com 50 e vai
               puxando mais 30 conforme o cliente desce — é o que deixa a lista
               de 800 itens do depósito rolar sem travar. */
            <>
              <button type="button" className="dloja-voltar-cat" onClick={() => setCatAberta(null)}>
                ← Voltar pro cardápio
              </button>
              <SecaoProdutos
                cat={catAberta}
                titulo={catAberta === '__sem__' ? 'Outros' : catAberta}
                produtos={catAberta === '__sem__' ? semCategoria : (porCategoria.get(catAberta) ?? [])}
                qtdProduto={qtdProduto}
                lojaAberta={podePedir}
                abrirProduto={abrirProduto}
                addOne={addOne}
                removeOne={removeOne}
                definirQtdProduto={definirQtdProduto}
                inicial={PRIMEIRO_LOTE}
              />
            </>
          ) : (
          <>
            {/* Banners de promoção (mig 0270): o primeiro que o cliente vê. */}
            {bannersVisiveis.length > 0 && (
              <BannersLoja banners={bannersVisiveis} onAbrir={abrirBanner} />
            )}
            {/* Destaques da loja (mig 0258): antes das categorias, rolando pro lado. */}
            {destaques.length > 0 && (
              <FaixaDestaques
                produtos={destaques}
                qtdProduto={qtdProduto}
                lojaAberta={podePedir}
                abrirProduto={abrirProduto}
                addOne={addOne}
                removeOne={removeOne}
                definirQtdProduto={definirQtdProduto}
              />
            )}
            {catsVisiveis.map(cat => (
              <SecaoProdutos
                key={cat}
                cat={cat}
                titulo={cat === '__sem__' ? 'Outros' : cat}
                produtos={cat === '__sem__' ? semCategoria : (porCategoria.get(cat) ?? [])}
                refCallback={el => { catRefs.current[cat] = el }}
                qtdProduto={qtdProduto}
                lojaAberta={podePedir}
                abrirProduto={abrirProduto}
                addOne={addOne}
                removeOne={removeOne}
                definirQtdProduto={definirQtdProduto}
                previa={catalogoGrande ? PREVIA_POR_CATEGORIA : null}
                onVerMais={() => { setCatAberta(cat); window.scrollTo({ top: 0 }) }}
              />
            ))}
            {/* Chegou perto do fim: nasce o próximo lote de categorias. */}
            {secoesMontadas < todasCats.length && (
              <div ref={fimDasSecoesRef} style={{ height: 1 }} aria-hidden="true" />
            )}
          </>
          )
        )}
      </main>

      {totalItens > 0 && !drawerOpen && (
        <button className="dloja-cart-bar" onClick={() => setDrawerOpen(true)}>
          <span className="dloja-cart-bar-badge">{totalItens} {totalItens === 1 ? 'item' : 'itens'}</span>
          <span>Ver carrinho</span>
          <span className="dloja-cart-bar-total">R$ {fmt(subtotal)}</span>
        </button>
      )}

      {drawerOpen && (
        <div className="dloja-overlay" onClick={() => setDrawerOpen(false)}>
          <aside
            ref={drawerRef}
            className="dloja-drawer"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Carrinho"
          >
            <div className="dloja-drawer-header">
              <h2 className="dloja-drawer-title">Carrinho</h2>
              <button className="dloja-drawer-close" onClick={() => setDrawerOpen(false)} aria-label="Fechar">
                <IconX />
              </button>
            </div>

            <div className="dloja-drawer-body">
              {itens.map(item => (
                <div key={item.key} className="dloja-drawer-item">
                  <div className="dloja-drawer-item-info">
                    <span className="dloja-drawer-item-nome">{item.nome}</span>
                    {item.complementos?.length > 0 && (
                      <span style={{ fontSize: 12, color: 'var(--dl-text-muted)', lineHeight: 1.4, display: 'block', marginTop: 2 }}>
                        {item.complementos.map(c => `${Number(c.qtd ?? 1)}× ${c.nome}`).join(', ')}
                      </span>
                    )}
                    {/* Esqueceu a linguiça? Reabre a montagem já marcada e o que ele
                        confirmar SUBSTITUI esta linha — sem limpar a sacola e
                        montar tudo de novo. (O atacado tem o "Trocar sabores" ao lado.) */}
                    {item.complementos?.length > 0 && !qtdTravada(item) && (
                      <button type="button" className="dloja-item-trocar" style={{ marginTop: 6 }}
                        onClick={() => trocarMontagem(item)}>
                        ✏️ Editar o que escolhi
                      </button>
                    )}
                    <span className="dloja-drawer-item-preco">R$ {fmt(item.preco)} cada</span>
                  </div>
                  <div className="dloja-drawer-item-ctrl">
                    {/* Montagem de atacado: a quantidade É a soma dos sabores, e
                        mexer nela por fora faria a comanda mentir. Os botões
                        +/− ficavam só apagados, sem dizer o que fazer — quem
                        montou 10 e queria 15 achava que o site tinha travado.
                        No lugar deles vai o caminho certo: reabrir a montagem. */}
                    {qtdTravada(item) ? (
                      <button
                        type="button"
                        className="dloja-item-trocar"
                        onClick={() => trocarMontagem(item)}
                      >
                        <span className="dloja-item-trocar-qtd">{item.quantidade}</span>
                        Trocar sabores
                      </button>
                    ) : (
                      <div className="dloja-qty">
                        <button className="dloja-qty-btn" onClick={() => removeOne(item.key)} aria-label="Remover um">
                          <IconMinus />
                        </button>
                        <QtdCampo valor={item.quantidade} onMudar={n => definirQtdKey(item.key, n)} />
                        <button className="dloja-qty-btn" onClick={() => incKey(item.key)} aria-label="Adicionar um">
                          <IconPlus />
                        </button>
                      </div>
                    )}
                    <span className="dloja-drawer-item-sub">R$ {fmt(item.quantidade * Number(item.preco))}</span>
                    <button className="dloja-drawer-item-del" onClick={() => removeItem(item.key)} aria-label={`Remover ${item.nome}`}>
                      <IconTrash />
                    </button>
                  </div>
                  {/* Recado só deste item (ex.: sem cebola). Sai no papel da cozinha
                      embaixo do item certo. No modo "alterar pedido" não aparece:
                      aquele caminho não leva recado pro pedido. */}
                  {!pedidoAlterando && (
                    <>
                      <input
                        className="dloja-drawer-item-obs"
                        type="text"
                        maxLength={140}
                        value={item.observacao ?? ''}
                        onChange={e => mudarObsKey(item.key, e.target.value)}
                        placeholder="📝 Observação do item (ex: sem cebola)"
                        aria-label={`Observação de ${item.nome}`}
                      />
                      {podeSepararKey(item) && (
                        <button type="button" className="dloja-drawer-item-sep" onClick={() => separarUmKey(item.key)}>
                          ✂️ Separar 1 (recado só pra ele)
                        </button>
                      )}
                    </>
                  )}
                </div>
              ))}
            </div>

            <div className="dloja-drawer-footer">
              <div className="dloja-drawer-linha">
                <span>Subtotal</span>
                <span>R$ {fmt(subtotal)}</span>
              </div>
              <div className="dloja-drawer-linha">
                <span>Taxa de entrega</span>
                <span style={taxaIndefinida ? { color: 'var(--dl-text-muted)' } : undefined}>
                  {taxaIndefinida ? 'A calcular' : taxaEntrega === 0 ? 'Grátis' : `R$ ${fmt(taxaEntrega)}`}
                </span>
              </div>
              <div className="dloja-drawer-linha dloja-drawer-total">
                <span>Total</span>
                <strong>
                  R$ {fmt(pedidoAlterando ? subtotal + (Number(pedidoAlterando.taxa_entrega) || 0) : total)}
                  {(!pedidoAlterando && taxaIndefinida) ? ' + entrega' : ''}
                </strong>
              </div>

              {pedidoAlterando ? (
                <>
                  {/* O total pode CAIR mesmo somando item: 9 + 1 = 10 entra na
                      faixa de atacado e o pedido inteiro barateia. Dizer isso
                      aqui evita o "por que baixou?" no WhatsApp depois. */}
                  <div style={{ fontSize: 12.5, lineHeight: 1.5, marginBottom: 8, color: 'var(--dl-text-muted)' }}>
                    Antes: R$ {fmt(pedidoAlterando.total)} · a entrega não é cobrada de novo.
                  </div>
                  {erroAlteracao && (
                    <div style={{ fontSize: 12.5, color: '#dc2626', marginBottom: 8 }}>{erroAlteracao}</div>
                  )}
                  <button
                    className="dloja-btn-finalizar"
                    onClick={pedirAlteracao}
                    disabled={enviandoAlteracao || itens.length === 0}
                  >
                    {enviandoAlteracao ? 'Enviando...' : `Pedir alteração do #${pedidoAlterando.numero_pedido}`}
                  </button>
                </>
              ) : (
                <button
                  className="dloja-btn-finalizar"
                  onClick={handleFinalizar}
                  disabled={!podeFinalizar}
                >
                  {sacolaSoEnc ? '🎂 Escolher a data da encomenda' : (lojaAberta ? 'Finalizar pedido' : (agendamentoLigado ? '🗓️ Agendar pedido' : 'Loja fechada'))}
                </button>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* PIX da diferença. Fica por cima de tudo porque é o passo que decide:
          sem esse pagamento a loja nunca vê a mudança, e o cliente precisa
          entender isso ANTES de fechar a tela achando que já pediu. */}
      {pixAlteracao && (
        <div style={{
          // 3100: acima de TUDO — a barra de categorias é 90, a sacola 200 e a
          // foto ampliada 3000. Em 60 a barra de categorias atravessava o QR
          // no meio, e o cliente não conseguia apontar a câmera.
          position: 'fixed', inset: 0, zIndex: 3100, background: 'rgba(0,0,0,.75)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
        }}>
          <div style={{
            width: 'min(400px, 100%)', maxHeight: '92vh', overflowY: 'auto',
            background: 'var(--dl-surface, #fff)', color: 'var(--dl-text)',
            borderRadius: 16, padding: 20, textAlign: 'center',
          }}>
            {pixConfirmado ? (
              /* O Mercado Pago confirmou. Quem diz que pagou é ele, não o
                 cliente — por isso não existe botão "já paguei" aqui. */
              <>
                <div style={{ fontSize: 46, lineHeight: 1, marginBottom: 8 }}>✅</div>
                <h3 style={{ margin: '0 0 6px', fontSize: 17, fontWeight: 800 }}>
                  Pagamento confirmado!
                </h3>
                <p style={{ margin: '0 0 16px', fontSize: 13, lineHeight: 1.55, opacity: .8 }}>
                  A loja já recebeu seu pedido de mudança e está confirmando se
                  dá tempo. Se não der, o dinheiro volta.
                </p>
                <button type="button"
                  onClick={() => { setPixAlteracao(null); setPixConfirmado(false); setDrawerOpen(false); navigate(`/pedido/${pedidoAlterando.id}`) }}
                  style={{
                    width: '100%', padding: '13px', borderRadius: 10, border: 'none', cursor: 'pointer',
                    background: '#22c55e', color: '#fff', fontSize: 15, fontWeight: 800,
                  }}>
                  Acompanhar o pedido
                </button>
              </>
            ) : (
              <>
                <h3 style={{ margin: '0 0 6px', fontSize: 17, fontWeight: 800 }}>
                  Falta pagar R$ {fmt(pixAlteracao.valor)}
                </h3>
                <p style={{ margin: '0 0 14px', fontSize: 13, lineHeight: 1.55, opacity: .8 }}>
                  Você já pagou o pedido, e o que você juntou agora custa isso a mais.
                  Pague o PIX e a loja recebe seu pedido de mudança na hora — ela ainda
                  confirma se dá tempo, e se não der o dinheiro volta.
                </p>

                {pixAlteracao.qr_code_base64 && (
                  <img
                    src={`data:image/png;base64,${pixAlteracao.qr_code_base64}`}
                    alt="QR code do PIX"
                    style={{ width: 220, height: 220, margin: '0 auto 12px', display: 'block', borderRadius: 8, background: '#fff' }}
                  />
                )}

                <button type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(pixAlteracao.qr_code ?? '')
                    setPixCopiado(true)
                    setTimeout(() => setPixCopiado(false), 2500)
                  }}
                  style={{
                    width: '100%', padding: '13px', borderRadius: 10, border: 'none', cursor: 'pointer',
                    background: '#7c3aed', color: '#fff', fontSize: 15, fontWeight: 800, marginBottom: 10,
                  }}>
                  {pixCopiado ? '✓ Copiado!' : 'Copiar código PIX'}
                </button>

                {/* Fica claro que ninguém precisa avisar nada: a tela vira
                    sozinha assim que o dinheiro entra. */}
                <div style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7,
                  fontSize: 12.5, opacity: .75, marginBottom: 12,
                }}>
                  <span style={{
                    width: 8, height: 8, borderRadius: 999, background: '#7c3aed',
                    display: 'inline-block', animation: 'dlojaPulse 1.2s ease-in-out infinite',
                  }} />
                  Esperando o pagamento — esta tela avisa sozinha
                </div>

                <button type="button"
                  onClick={() => { setPixAlteracao(null); setDrawerOpen(false); navigate(`/pedido/${pedidoAlterando.id}`) }}
                  style={{
                    width: '100%', padding: '11px', borderRadius: 10, cursor: 'pointer',
                    border: '1px solid var(--dl-border-2, #ddd)', background: 'transparent',
                    color: 'var(--dl-text-muted)', fontSize: 13.5,
                  }}>
                  Pagar depois
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {optProduto && (
        <OptionsModal
          key={optProduto.id}
          produto={optProduto}
          draftKey={draftKey}
          rascunho={preMarcado ?? (rascunho?.produtoId === optProduto.id ? rascunho.sel : null)}
          lojaAberta={podePedir || optProduto.sob_encomenda === true}
          onClose={() => { limparRascunho(); setPreMarcado(null); setRefazendo(null); setOptProduto(null) }}
          onConfirm={(selecoes, precoUnit, qtdItem, obs) => { limparRascunho(); setPreMarcado(null); addCombo(optProduto, selecoes, precoUnit, qtdItem, obs) }}
        />
      )}

      <AvisoCookies loja={loja} />
    </div>
  )
}

// Uma categoria do cardápio. Ela mesma decide quantos itens ficam no DOM:
// começa com um punhado e cresce sozinha quando o cliente chega no fim dela.
// Sem isto, "Higiene Pessoal" do depósito nascia com 882 cartões de uma vez —
// o celular travava antes de desenhar qualquer coisa na tela.
const ITENS_POR_VEZ = 30

// Catálogo de mercado/depósito abre em PRÉVIA (mig visual 02/09/2026): mostra
// alguns itens de cada categoria e um "Ver mais", igual ao mercado do iFood.
// O depósito tem 4.278 produtos em 19 categorias — desenhar 19 seções cheias
// fazia o celular engasgar antes de mostrar qualquer coisa. Restaurante (o mais
// gordo tem 218) continua abrindo com tudo à mostra, como sempre foi.
const CATALOGO_GRANDE = 300
const PREVIA_POR_CATEGORIA = 4
const PRIMEIRO_LOTE = 50   // ao abrir a categoria inteira

// Faixa "Destaques" (mig 0258). A loja escolhe com a estrela o que vai aqui —
// os que mais vendem, a promoção do dia. Rola pro LADO de propósito: fica no
// topo sem empurrar pra baixo o cardápio, que é o que o cliente veio ver.
// É o mesmo ProdutoCard do resto da loja (preço, promoção, +/−), só que em pé.
// Carrossel dos banners de promoção (mig 0270). Passa sozinho a cada 5 s e
// para enquanto o cliente arrasta.
function BannersLoja({ banners, onAbrir }) {
  const trilho = useRef(null)
  const [atual, setAtual] = useState(0)
  const mexendo = useRef(false)

  useEffect(() => {
    if (banners.length < 2) return
    const id = setInterval(() => {
      const el = trilho.current
      if (!el || mexendo.current) return
      const prox = (Math.round(el.scrollLeft / el.clientWidth) + 1) % banners.length
      el.scrollTo({ left: prox * el.clientWidth, behavior: 'smooth' })
    }, 5000)
    return () => clearInterval(id)
  }, [banners.length])

  return (
    <section className="dloja-banners" aria-label="Promoções">
      <div
        className="dloja-banners-trilho"
        ref={trilho}
        onScroll={e => setAtual(Math.round(e.currentTarget.scrollLeft / e.currentTarget.clientWidth))}
        onPointerDown={() => { mexendo.current = true }}
        onPointerUp={() => { setTimeout(() => { mexendo.current = false }, 3000) }}
      >
        {banners.map(b => (
          <button key={b.id} type="button" className="dloja-banner-item" onClick={() => onAbrir(b)}>
            <img src={b.imagem_url} alt={b.promocao || 'Promoção'} loading="lazy" />
          </button>
        ))}
      </div>
      {banners.length > 1 && (
        <div className="dloja-banners-pontos">
          {banners.map((b, i) => <span key={b.id} className={i === atual ? 'on' : ''} />)}
        </div>
      )}
    </section>
  )
}

function FaixaDestaques({ produtos, qtdProduto, lojaAberta, abrirProduto, addOne, removeOne, definirQtdProduto }) {
  return (
    <section className="dloja-destaques" aria-label="Destaques">
      <div className="dloja-cat-head">
        <h2 className="dloja-destaques-titulo">⭐ Destaques</h2>
        {produtos.length > 2 && <span className="dloja-destaques-dica">arraste pro lado →</span>}
      </div>
      <div className="dloja-destaques-trilho">
        {produtos.map(p => (
          <ProdutoCard
            key={p.id}
            produto={p}
            quantidade={qtdProduto(p.id)}
            lojaAberta={lojaAberta}
            onAdd={() => abrirProduto(p)}
            onMais={() => (p.complementos?.length ? abrirProduto(p) : addOne(p))}
            onRemove={() => removeOne(String(p.id))}
            onQtd={p.complementos?.length ? null : (n => definirQtdProduto(p, n))}
          />
        ))}
      </div>
    </section>
  )
}

function SecaoProdutos({
  titulo, cat, produtos, refCallback, qtdProduto, lojaAberta, abrirProduto, addOne, removeOne, definirQtdProduto,
  previa = null, onVerMais = null, inicial = ITENS_POR_VEZ,
}) {
  const [visiveis, setVisiveis] = useState(inicial)
  const fimRef = useRef(null)
  // Na prévia o rodapé de "carregar mais" não existe: quem quer o resto clica
  // em Ver mais e vai pra categoria inteira.
  const lista = previa ? produtos.slice(0, previa) : produtos.slice(0, visiveis)
  const faltam = produtos.length - lista.length

  useEffect(() => { setVisiveis(inicial) }, [produtos, inicial])
  useEffect(() => {
    if (previa || visiveis >= produtos.length) return
    const el = fimRef.current
    if (!el) return
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) setVisiveis(n => Math.min(n + ITENS_POR_VEZ, produtos.length))
    }, { rootMargin: '600px' })
    io.observe(el)
    return () => io.disconnect()
  }, [visiveis, produtos.length, previa])

  return (
    <section className="dloja-section" ref={refCallback} data-cat={cat}>
      <div className="dloja-cat-head">
        <h2 className="dloja-cat-title">{titulo}</h2>
        {previa && faltam > 0 && (
          <button type="button" className="dloja-ver-mais" onClick={onVerMais}>
            Ver mais <span>{faltam}</span>
          </button>
        )}
      </div>
      <div className="dloja-produtos">
        {lista.map(p => (
          <ProdutoCard
            key={p.id}
            produto={p}
            quantidade={qtdProduto(p.id)}
            lojaAberta={lojaAberta}
            onAdd={() => abrirProduto(p)}
            onMais={() => (p.complementos?.length ? abrirProduto(p) : addOne(p))}
            onRemove={() => removeOne(String(p.id))}
            onQtd={p.complementos?.length ? null : (n => definirQtdProduto(p, n))}
          />
        ))}
      </div>
      {previa && faltam > 0 && (
        <button type="button" className="dloja-ver-mais-larga" onClick={onVerMais}>
          Ver todos os {produtos.length} itens de {titulo}
        </button>
      )}
      {!previa && visiveis < produtos.length && <div ref={fimRef} style={{ height: 1 }} aria-hidden="true" />}
    </section>
  )
}

// Foto do produto em tela cheia, por cima de tudo. Vai por portal no body
// porque o card vive dentro de containers que rolam — de dentro deles, um
// `position: fixed` fica preso ao pedaço visível e a foto sairia cortada.
function FotoAmpliada({ src, alt, onFechar }) {
  useEffect(() => {
    const aoTeclar = e => { if (e.key === 'Escape') onFechar() }
    document.addEventListener('keydown', aoTeclar)
    // Trava a rolagem do fundo: no celular, arrastar a foto rolava o cardápio
    // atrás e o cliente perdia o lugar onde estava.
    const antes = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', aoTeclar)
      document.body.style.overflow = antes
    }
  }, [onFechar])

  return createPortal(
    <div className="dloja-foto-zoom" onClick={onFechar} role="dialog" aria-modal="true" aria-label={alt}>
      <button type="button" className="dloja-foto-zoom-fechar" onClick={onFechar} aria-label="Fechar">✕</button>
      <img src={src} alt={alt} onClick={e => e.stopPropagation()} />
      <span className="dloja-foto-zoom-nome">{alt}</span>
    </div>,
    document.body,
  )
}

function ProdutoCard({ produto, quantidade, lojaAberta: lojaAbertaProp, onAdd, onMais, onRemove, onQtd }) {
  const [zoom, setZoom] = useState(false)
  // Encomenda (mig 0452) vende com a loja fechada: o dia é escolhido no checkout.
  const lojaAberta = lojaAbertaProp || produto.sob_encomenda === true
  const temComplementos = produto.complementos?.length > 0
  // Preço "a partir de" = base + as opções obrigatórias mais baratas (o `min` de
  // cada grupo). Sem isso, um produto "monte" com base 0 (ex: pizza 2 sabores)
  // mostraria "a partir de R$ 0,00".
  const minExtra = (produto.complementos ?? []).reduce((s, g) => {
    const n = g.min ?? 0
    if (n <= 0) return s
    const precos = (g.opcoes ?? []).map(o => Number(o.preco_adicional || 0)).sort((a, b) => a - b)
    // Grupo que cobra pelo mais caro: pegar n opções baratas custa o preço de UMA.
    if (cobraPeloMaior(g)) return s + (precos[0] ?? 0)
    return s + precos.slice(0, n).reduce((a, b) => a + b, 0)
  }, 0)
  const precoBase = Number(produto.preco) + minExtra
  const faixa1 = menorFaixa(produto.faixas_preco)
  // Promocao (mig 0202): o que vende nao e o "R$ 15,00", e o R$ 18,00 riscado
  // do lado. Sem o de antes, o cliente nao sabe que esta levando mais barato.
  const riscado = precoRiscado(produto.preco, produto.preco_promocional)
  const precoMostrado = riscado ? Number(produto.preco_promocional) + minExtra : precoBase
  return (
    <div className="dloja-prod-card" data-prod-id={produto.id}>
      <div className="dloja-prod-foto">
        {produto.foto_url
          ? (
            // No card a foto é pequena e cortada (object-fit: cover). Clicar
            // abre ela inteira: é a foto que vende o prato, e no celular o
            // pedaço que aparece muitas vezes não é o que o cliente quer ver.
            <button
              type="button"
              className="dloja-prod-foto-btn"
              onClick={() => setZoom(true)}
              aria-label={`Ver a foto de ${produto.nome}`}
            >
              {/* lazy: sem isso o celular baixa a foto de TODOS os itens montados
                  de uma vez. Na pizzaria, com foto de 2,5 MB, isso é dezenas de
                  MB do 4G do cliente antes de ele rolar a primeira tela. */}
              <img src={produto.foto_url} alt={produto.nome} className="dloja-prod-img" loading="lazy" decoding="async" />
            </button>
          )
          : (
            <div className="dloja-prod-placeholder">
              <IconImage />
            </div>
          )
        }
      </div>
      {zoom && produto.foto_url && (
        <FotoAmpliada src={produto.foto_url} alt={produto.nome} onFechar={() => setZoom(false)} />
      )}
      <div className="dloja-prod-info">
        <p className="dloja-prod-nome">{produto.nome}</p>
        {produto.descricao && (
          <p className="dloja-prod-desc">{produto.descricao}</p>
        )}
        <p className="dloja-prod-preco">
          {temComplementos && <span style={{ fontSize: 11, color: 'var(--dl-text-muted)', fontWeight: 500 }}>a partir de </span>}
          {riscado && (
            <span style={{
              textDecoration: 'line-through', color: 'var(--dl-text-muted)',
              fontWeight: 500, fontSize: '0.82em', marginRight: 6,
            }}>
              R$ {fmt(riscado + minExtra)}
            </span>
          )}
          <span style={riscado ? { color: '#22c55e' } : undefined}>R$ {fmt(precoMostrado)}</span>
        </p>
        {/* Chamada do atacado no card: o desconto só vende se o cliente souber
            que ele existe antes de abrir o produto. */}
        {produto.sob_encomenda && (
          <p style={{ fontSize: 11.5, color: '#a78bfa', fontWeight: 700, margin: '2px 0 0' }}>
            🎂 Sob encomenda{Number(produto.qtd_minima) > 1 ? ` · mínimo ${produto.qtd_minima} un.` : ''} · a data você escolhe no pedido
          </p>
        )}
        {faixa1 && (
          <p style={{ fontSize: 11.5, color: '#22c55e', fontWeight: 700, margin: '2px 0 0' }}>
            {faixa1.qtd_min}+ por R$ {fmt(faixa1.preco)} cada
          </p>
        )}
      </div>
      <div className="dloja-prod-acao">
        {temComplementos ? (
          // Produtos com opções: sempre abre o modal pra escolher (montar)
          <button
            className="dloja-btn-add"
            onClick={onAdd}
            disabled={!lojaAberta}
            aria-label={`Montar ${produto.nome}`}
            style={quantidade > 0 ? { position: 'relative' } : undefined}
          >
            <IconPlus size={14} />
            {quantidade > 0 && (
              <span style={{
                position: 'absolute', top: -6, right: -6, minWidth: 18, height: 18, padding: '0 4px',
                borderRadius: 9, background: '#22c55e', color: '#04120a', fontSize: 11, fontWeight: 800,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}>{quantidade}</span>
            )}
          </button>
        ) : quantidade === 0 ? (
          <button
            className="dloja-btn-add"
            onClick={onAdd}
            disabled={!lojaAberta}
            aria-label={`Adicionar ${produto.nome}`}
          >
            <IconPlus size={14} />
          </button>
        ) : (
          <div className="dloja-qty dloja-qty--card">
            <button className="dloja-qty-btn" onClick={onRemove} aria-label="Remover um">
              <IconMinus size={14} />
            </button>
            {/* Produto montado junta vários combos numa quantidade só: digitar
                aqui não teria como saber de qual combo tirar. Esse fica no
                +/−, e o ajuste fino acontece dentro da sacola. */}
            {onQtd
              ? <QtdCampo valor={quantidade} onMudar={onQtd} />
              : <span className="dloja-qty-val">{quantidade}</span>}
            {/* O "+" de quem JÁ tem o item na sacola soma direto, sem pop-up:
                o pop-up é da PRIMEIRA vez, pra ver foto, preço e escrever a
                observação. Quem está repetindo não quer tela nenhuma. */}
            <button className="dloja-qty-btn dloja-qty-btn--primary" onClick={onMais ?? onAdd} disabled={!lojaAberta} aria-label="Adicionar um">
              <IconPlus size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

// ── Modal "monte seu produto" (complementos: proteínas, saladas, etc.) ──
// Quais opções do grupo estão escolhidas, como [idDaOpcao, quantidade].
function escolhidasDe(sel, grupoId) {
  return Object.entries(sel?.[grupoId] ?? {}).filter(([, q]) => Number(q) > 0)
}
// Quantas opções DIFERENTES (é o que "escolha 2 sabores" conta).
function nEscolhidas(sel, grupoId) {
  return escolhidasDe(sel, grupoId).length
}
// Quantas UNIDADES somando tudo (é o que o atacado conta: 500 + 100 = 600).
function somaQtd(sel, grupoId) {
  return escolhidasDe(sel, grupoId).reduce((t, [, q]) => t + (Number(q) || 0), 0)
}

// Exportada pro app do cliente (PortalLoja) abrir a MESMA janela de escolha de sabores/bordas.
export function OptionsModal({ produto, draftKey, rascunho, onClose, onConfirm, lojaAberta = true }) {
  const grupos = produto.complementos ?? []
  // seleção: { [grupoId]: { [opcaoId]: quantidade } } — começa do rascunho, se
  // voltou de um recarregamento no meio da montagem.
  //
  // Era um Set de ids. Virou mapa por causa do atacado (mig 0200), onde o
  // cliente não marca o sabor, ele diz QUANTO quer de cada um. Grupo normal
  // grava quantidade 1, então a regra de "escolha 2" segue contando opções.
  const [sel, setSel] = useState(() => {
    const init = {}
    for (const g of grupos) {
      const bruto = rascunho?.[g.id]
      // Rascunho salvo antes dessa mudança é uma lista de ids: converte pra
      // quantidade 1 em vez de perder a montagem pela metade.
      init[g.id] = Array.isArray(bruto)
        ? Object.fromEntries(bruto.filter(Boolean).map(id => [id, 1]))
        : { ...(bruto ?? {}) }
    }
    return init
  })

  // Guarda a montagem a cada escolha. É o que faz a quentinha pela metade
  // voltar inteira se a página recarregar (atualização do app, aba descartada
  // pelo celular, toque sem querer no voltar).
  useEffect(() => {
    if (!draftKey) return
    try {
      const plano = {}
      let temAlgo = false
      for (const gid of Object.keys(sel)) {
        const escolhas = Object.fromEntries(escolhidasDe(sel, gid))
        plano[gid] = escolhas
        if (Object.keys(escolhas).length > 0) temAlgo = true
      }
      if (temAlgo) {
        localStorage.setItem(draftKey, JSON.stringify({ produtoId: produto.id, sel: plano, ts: Date.now() }))
      } else {
        localStorage.removeItem(draftKey)
      }
    } catch { /* localStorage indisponível */ }
  }, [sel, draftKey, produto.id])

  // Refs pra rolar sozinho de um grupo pro outro (ver `avancar` abaixo).
  const corpoRef = useRef(null)
  const gruposRef = useRef({})
  const [destaque, setDestaque] = useState(null)
  // "Sem cebola", "ponto da carne": o recado desta linha do pedido. Vai pra
  // sacola, pro pedido e pra cozinha — é o mesmo campo que já existia lá
  // dentro da sacola, agora também aqui, com o produto na frente.
  const [obs, setObs] = useState('')

  // Fechou um grupo (escolheu o tanto que podia)? Leva o cliente pro próximo
  // que ainda aceita escolha. Nasceu da pizzaria: o cliente marcava o sabor,
  // não descia mais e a BORDA passava batida — vendia pouca borda porque
  // ninguém via que existia.
  function avancar(grupoFeito, selAtual) {
    const i = grupos.findIndex(g => g.id === grupoFeito.id)
    const proximo = grupos.slice(i + 1).find(g =>
      !g.modo_quantidade && nEscolhidas(selAtual, g.id) < (g.max ?? 1))
    if (!proximo) return
    setDestaque(proximo.id)
    requestAnimationFrame(() => {
      const corpo = corpoRef.current
      const alvo = gruposRef.current[proximo.id]
      if (!corpo || !alvo) return
      const topo = corpo.scrollTop + (alvo.getBoundingClientRect().top - corpo.getBoundingClientRect().top) - 10
      corpo.scrollTo({ top: topo, behavior: 'smooth' })
    })
  }

  // O destaque é só o piscar do grupo pro qual pulamos — apaga sozinho.
  useEffect(() => {
    if (!destaque) return
    const t = setTimeout(() => setDestaque(null), 1600)
    return () => clearTimeout(t)
  }, [destaque])

  function toggle(grupo, opcao) {
    const atual = { ...(sel[grupo.id] ?? {}) }
    const marcando = !(Number(atual[opcao.id]) > 0)
    if (!marcando) {
      delete atual[opcao.id]
    } else {
      if (grupo.max === 1) for (const k of Object.keys(atual)) delete atual[k]  // rádio
      if (Object.keys(atual).length >= grupo.max) return   // limite atingido (checkbox)
      atual[opcao.id] = 1
    }
    const novo = { ...sel, [grupo.id]: atual }
    setSel(novo)
    if (marcando && Object.keys(atual).length >= (grupo.max ?? 1)) avancar(grupo, novo)
  }

  // Atacado: grava a quantidade daquela opção. Zero apaga a linha (fica igual a
  // não ter escolhido). Sem teto — quem compra 500 picolés tem que conseguir.
  function setQtd(grupo, opcao, valor) {
    const n = Math.max(0, Math.floor(Number(valor) || 0))
    setSel(prev => {
      const atual = { ...(prev[grupo.id] ?? {}) }
      if (n > 0) atual[opcao.id] = n
      else delete atual[opcao.id]
      return { ...prev, [grupo.id]: atual }
    })
  }

  const selecoes = grupos.flatMap(g =>
    escolhidasDe(sel, g.id).map(([oid, q]) => {
      const o = g.opcoes.find(x => String(x.id) === String(oid))
      return {
        grupoId: g.id, grupo: g.nome, opcaoId: oid, nome: o?.nome ?? '',
        preco: Number(o?.preco_adicional ?? 0),
        qtd: Number(q) || 1,
        // Marca pra comanda/cupom não multiplicar de novo pela quantidade do
        // item: aqui os sabores DIVIDEM o total, não multiplicam (itensPedido.js).
        absoluto: !!g.modo_quantidade,
      }
    })
  )

  // Quantas unidades esse item leva. No atacado é a soma dos sabores (500 + 100
  // = 600) — e é essa quantidade que dá baixa certa no estoque.
  const grupoQtd = grupos.find(g => g.modo_quantidade)
  const qtdItem = grupoQtd ? somaQtd(sel, grupoQtd.id) : 1

  // Preco de atacado entra sozinho quando a quantidade alcanca a faixa.
  const precoBase = precoPorQuantidade(produto.preco, produto.faixas_preco, qtdItem, produto.preco_promocional)
  const faixa = faixaAplicada(produto.faixas_preco, qtdItem)
  const riscado = precoRiscado(produto.preco, produto.preco_promocional)
  const adicional = adicionalComplementos(grupos, selecoes)
  // Opção que custa a mais entra rateada no total, pra o item ter UM preço
  // unitário e o subtotal (qtd × unitário) continuar batendo.
  const precoUnit = qtdItem > 0 ? precoBase + adicional / qtdItem : precoBase + adicional
  const totalItem = precoUnit * (qtdItem || 1)

  const faltando = grupos.filter(g => (g.modo_quantidade || g.permite_repetir)
    ? somaQtd(sel, g.id) < (g.min ?? 0)
    : nEscolhidas(sel, g.id) < (g.min ?? 0))
  // Com a loja fechada esta tela ainda ABRE (o link do robô e o banner levam
  // direto nela, e ver foto e preço é o que o cliente veio fazer) — só não
  // deixa pôr na sacola, igual ao "+" do card, que fica apagado.
  const podeAdd = lojaAberta && faltando.length === 0 && qtdItem > 0

  return (
    <div className="dloja-overlay" onClick={onClose}>
      <aside className="dloja-drawer" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={`Montar ${produto.nome}`}>
        {/* A foto É o topo do modal: encostada na borda de cima da tela, com o
            nome por cima dela. Antes ela ficava dentro da lista e grudava no
            meio do caminho — aparecia cortada numa faixa feia e sobrava um vão
            vazio acima. */}
        <div className={`dloja-drawer-topo${produto.foto_url ? ' com-foto' : ''}`}>
          {produto.foto_url && (
            <img src={produto.foto_url} alt={produto.nome} className="dloja-drawer-foto" />
          )}
          <div className="dloja-drawer-header">
            <h2 className="dloja-drawer-title">{produto.nome}</h2>
            <button className="dloja-drawer-close" onClick={onClose} aria-label="Fechar"><IconX /></button>
          </div>
        </div>

        <div className="dloja-drawer-body" ref={corpoRef}>
          {/* pre-wrap: a descricao e o unico lugar onde a loja avisa coisa do
              tipo "nao aceitamos balde de retorno sujo". Sem isso as linhas do
              aviso viravam um paragrafo unico e ninguem lia. */}
          {produto.descricao && (
            <p style={{ fontSize: 13, color: 'var(--dl-text-muted)', margin: '0 0 12px', whiteSpace: 'pre-wrap' }}>{produto.descricao}</p>
          )}
          {riscado && (
            <p style={{ fontSize: 13.5, margin: '0 0 12px', fontWeight: 700 }}>
              <span style={{ textDecoration: 'line-through', color: 'var(--dl-text-muted)', fontWeight: 500 }}>
                R$ {fmt(riscado)}
              </span>
              <span style={{ color: '#22c55e', marginLeft: 8 }}>
                R$ {fmt(Number(produto.preco_promocional))} · promoção
              </span>
            </p>
          )}
          {/* O preço no TOPO, não só no botão: agora o pop-up abre pra todo
              produto (até o que não tem opção), e ele é a vitrine do item —
              foto, descrição e quanto custa, antes de qualquer escolha. */}
          {/* Produto "monte a sua" tem base 0 — o preço vem dos sabores. Mostrar
              "R$ 0,00" no topo seria mentira; nesse caso o valor aparece só no
              botão, que já soma a montagem. */}
          {!riscado && precoBase > 0 && (
            <p style={{ fontSize: 16, fontWeight: 800, margin: '0 0 12px' }}>
              R$ {fmt(precoBase)}
              {faixa && (
                <span style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#22c55e', marginTop: 2 }}>
                  a partir de {faixa.qtd_min} un: R$ {fmt(faixa.preco)} cada
                </span>
              )}
            </p>
          )}
          {grupos.map(grupo => {
            const qtdSel = nEscolhidas(sel, grupo.id)
            const totalGrupo = somaQtd(sel, grupo.id)
            const obrig = (grupo.min ?? 0) > 0
            const repete = !!grupo.permite_repetir && !grupo.modo_quantidade && (grupo.max ?? 1) > 1
            const incompleto = (grupo.modo_quantidade || repete)
              ? totalGrupo < (grupo.min ?? 0)
              : qtdSel < (grupo.min ?? 0)
            const pulouPraCa = destaque === grupo.id
            return (
              <div key={grupo.id} ref={el => { gruposRef.current[grupo.id] = el }} style={{
                marginBottom: 18, borderRadius: 12, transition: 'box-shadow .3s, background .3s',
                boxShadow: pulouPraCa ? '0 0 0 2px #22c55e' : 'none',
                background: pulouPraCa ? 'rgba(34,197,94,.07)' : 'transparent',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                  <span style={{ fontWeight: 700, fontSize: 14.5, color: 'var(--dl-text)' }}>{grupo.nome}</span>
                  <span style={{
                    fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 6,
                    background: incompleto ? 'rgba(239,68,68,.15)' : 'var(--dl-surface-2)',
                    color: incompleto ? '#f87171' : 'var(--dl-text-muted)',
                  }}>
                    {grupo.modo_quantidade
                      ? (totalGrupo > 0
                          ? `${totalGrupo} ${totalGrupo === 1 ? 'unidade' : 'unidades'}`
                          : (obrig ? `Mínimo ${grupo.min}` : 'Escolha a quantidade'))
                      : grupo.min > 0 && grupo.min === grupo.max
                        ? `Escolha ${grupo.max}`
                        : repete && totalGrupo > 0
                          ? `${totalGrupo} de ${grupo.max}`
                          : `${obrig ? 'Obrigatório' : 'Opcional'}${grupo.max > 1 ? ` · até ${grupo.max}` : ''}`}
                  </span>
                </div>
                {cobraPeloMaior(grupo) && (
                  <p style={{ fontSize: 12, color: 'var(--dl-text-muted)', margin: '-2px 0 8px' }}>
                    Você paga pelo sabor mais caro que escolher.
                  </p>
                )}
                {blocosDeOpcoes(grupo.opcoes).map(bloco => (
                <div key={bloco.titulo ?? 'unico'} style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: bloco.titulo ? 12 : 0 }}>
                  {bloco.titulo && <p className="dloja-opt-bloco-titulo">{bloco.titulo}</p>}
                  {bloco.opcoes.map(opcao => {
                    const qtdOpcao = Number(sel[grupo.id]?.[opcao.id]) || 0
                    const marcado = qtdOpcao > 0
                    const bloqueado = !repete && !marcado && grupo.max > 1 && qtdSel >= grupo.max
                    // Repetir: o teto é o TOTAL de unidades do grupo, não as opções diferentes.
                    const tetoOpcao = repete ? Math.max(0, grupo.max - (totalGrupo - qtdOpcao)) : Infinity
                    const mudaQtd = (n) => setQtd(grupo, opcao, repete ? Math.min(n, tetoOpcao) : n)

                    // Atacado: linha com − / número / +. O número é um campo de
                    // verdade porque ninguém clica 500 vezes no + — desiste antes.
                    // Com `permite_repetir` usa a mesma linha, mas com teto no total.
                    if (grupo.modo_quantidade || repete) return (
                      <div
                        key={opcao.id}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 10, width: '100%',
                          padding: '8px 12px', borderRadius: 10,
                          border: `1.5px solid ${marcado ? '#22c55e' : 'var(--dl-border)'}`,
                          background: marcado ? 'rgba(34,197,94,.12)' : 'var(--dl-surface)',
                          color: 'var(--dl-text)',
                        }}
                      >
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <span style={{ display: 'block', fontSize: 14 }}>{opcao.nomeCurto ?? opcao.nome}</span>
                          {opcao.descricao && (
                            <span style={{ display: 'block', fontSize: 12, lineHeight: 1.35, color: 'var(--dl-text-muted)', marginTop: 2 }}>
                              {opcao.descricao}
                            </span>
                          )}
                        </span>
                        {repete && rotuloPrecoOpcao(grupo, opcao.preco_adicional, fmt) && (
                          <span style={{ fontSize: 13, color: '#22c55e', fontWeight: 700, flexShrink: 0 }}>
                            {rotuloPrecoOpcao(grupo, opcao.preco_adicional, fmt)}
                          </span>
                        )}
                        <div className="dloja-qty" style={{ flexShrink: 0 }}>
                          <button
                            type="button" className="dloja-qty-btn" aria-label={`Menos ${opcao.nome}`}
                            disabled={qtdOpcao <= 0}
                            onClick={() => mudaQtd(qtdOpcao - 1)}
                          >
                            <IconMinus />
                          </button>
                          <input
                            type="number" min="0" inputMode="numeric"
                            aria-label={`Quantidade de ${opcao.nome}`}
                            value={qtdOpcao === 0 ? '' : qtdOpcao}
                            placeholder="0"
                            onChange={e => mudaQtd(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                            onFocus={e => e.target.select()}
                            style={{
                              width: 62, textAlign: 'center', fontSize: 14, fontWeight: 700,
                              padding: '4px 2px', borderRadius: 8, border: '1px solid var(--dl-border)',
                              background: 'var(--dl-surface)', color: 'var(--dl-text)',
                            }}
                          />
                          <button
                            type="button" className="dloja-qty-btn" aria-label={`Mais ${opcao.nome}`}
                            disabled={repete && qtdOpcao >= tetoOpcao}
                            onClick={() => mudaQtd(qtdOpcao + 1)}
                          >
                            <IconPlus />
                          </button>
                        </div>
                      </div>
                    )

                    return (
                      <button
                        key={opcao.id}
                        type="button"
                        onClick={() => toggle(grupo, opcao)}
                        disabled={bloqueado}
                        style={{
                          display: 'flex', alignItems: opcao.descricao ? 'flex-start' : 'center', gap: 10, width: '100%', textAlign: 'left',
                          padding: '10px 12px', borderRadius: 10, cursor: bloqueado ? 'not-allowed' : 'pointer',
                          border: `1.5px solid ${marcado ? '#22c55e' : 'var(--dl-border)'}`,
                          background: marcado ? 'rgba(34,197,94,.12)' : 'var(--dl-surface)',
                          color: 'var(--dl-text)', opacity: bloqueado ? 0.4 : 1,
                        }}
                      >
                        <span style={{
                          width: 20, height: 20, flexShrink: 0, borderRadius: grupo.max === 1 ? '50%' : 6,
                          marginTop: opcao.descricao ? 1 : 0,
                          border: `2px solid ${marcado ? '#22c55e' : 'var(--dl-text-dim)'}`,
                          background: marcado ? '#22c55e' : 'transparent',
                          display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#04120a',
                        }}>
                          {marcado && <IconCheckSmall />}
                        </span>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <span style={{ display: 'block', fontSize: 14 }}>{opcao.nomeCurto ?? opcao.nome}</span>
                          {opcao.descricao && (
                            <span style={{ display: 'block', fontSize: 12, lineHeight: 1.35, color: 'var(--dl-text-muted)', marginTop: 2 }}>
                              {opcao.descricao}
                            </span>
                          )}
                        </span>
                        {rotuloPrecoOpcao(grupo, opcao.preco_adicional, fmt) && (
                          <span style={{ fontSize: 13, color: '#22c55e', fontWeight: 700, flexShrink: 0, marginTop: opcao.descricao ? 1 : 0 }}>
                            {rotuloPrecoOpcao(grupo, opcao.preco_adicional, fmt)}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
                ))}
              </div>
            )
          })}

          {/* OBSERVAÇÃO DO ITEM, na hora de escolher (09/10/2026). Ela já
              existia, mas só depois, lá dentro da sacola — e quem queria "sem
              cebola" só descobria no fim, se descobrisse. O lugar de dizer é
              aqui, com o produto na frente. */}
          <div style={{ marginTop: 4, marginBottom: 10 }}>
            <label htmlFor="dloja-obs-item" style={{ display: 'block', fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
              Alguma observação?
            </label>
            <textarea
              id="dloja-obs-item"
              value={obs}
              onChange={e => setObs(e.target.value.slice(0, 140))}
              rows={2}
              placeholder="Ex.: sem cebola, sem tomate, ponto da carne…"
              style={{
                width: '100%', resize: 'vertical', padding: '10px 12px', borderRadius: 10,
                border: '1px solid var(--dl-border)', background: 'var(--dl-bg)',
                color: 'var(--dl-text)', fontSize: 14, fontFamily: 'inherit', lineHeight: 1.4,
              }}
            />
            <p style={{ fontSize: 11.5, color: 'var(--dl-text-muted)', margin: '4px 0 0' }}>
              Vai junto com este item na cozinha. {140 - obs.length} caracteres.
            </p>
          </div>
        </div>

        <div className="dloja-drawer-footer">
          {/* No atacado o cliente precisa ver a conta antes de somar: quantas
              unidades deu, quanto está saindo cada uma e por que baixou. */}
          {grupoQtd && qtdItem > 0 && (
            <div style={{
              display: 'flex', alignItems: 'baseline', justifyContent: 'space-between',
              gap: 10, marginBottom: 8, fontSize: 13, color: 'var(--dl-text-muted)',
            }}>
              <span>
                <strong style={{ color: 'var(--dl-text)' }}>{qtdItem}</strong>{' '}
                {qtdItem === 1 ? 'unidade' : 'unidades'}
              </span>
              <span style={{ textAlign: 'right' }}>
                R$ {fmt(precoUnit)} cada
                {faixa && (
                  <span style={{ display: 'block', fontSize: 11.5, color: '#22c55e', fontWeight: 700 }}>
                    preço a partir de {faixa.qtd_min} unidades
                  </span>
                )}
              </span>
            </div>
          )}
          <button className="dloja-btn-finalizar" onClick={() => onConfirm(selecoes, precoUnit, qtdItem, obs)} disabled={!podeAdd}>
            {podeAdd
              ? `Adicionar · R$ ${fmt(totalItem)}`
              : !lojaAberta
                ? 'Loja fechada'
                : faltando.length
                  ? `Escolha: ${faltando.map(g => g.nome).join(', ')}`
                  : 'Escolha a quantidade'}
          </button>
        </div>
      </aside>
    </div>
  )
}

function IconCheckSmall() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  )
}
