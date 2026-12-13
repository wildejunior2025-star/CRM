import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabaseClient'
import NotaFiscalVenda from '../components/NotaFiscalVenda'
import { useAuth } from '../hooks/useAuth'
import ClientePicker from '../components/ClientePicker'
import EditarContaFechada from '../components/EditarContaFechada'
import { rotuloComanda } from '../lib/comanda'
import { imprimirHtml, montarContaPresencialHtml, appFwcDisponivel, aparelhoMovel } from '../utils/imprimirCupom'
import '../components/Page.css'
import { recadoDeErro } from '../lib/erroRede'
import { valesAtivos } from '../lib/constants'

const fmt = (v) => `R$ ${Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
// "2026-09-02" vira "02/09". Sem new Date() no meio: a data do banco não tem
// hora, e o fuso do navegador jogaria ela um dia pra trás.
const dataCurta = (d) => {
  const [, m, dia] = String(d ?? '').split('-')
  return dia && m ? `${dia}/${m}` : String(d ?? '')
}
// "seg 02/09" — no extrato o dia da semana diz mais que a data: o garçom lembra
// do sábado cheio, não do dia 30. Data montada na mão pelo mesmo motivo do
// dataCurta: new Date() num "2026-09-02" joga pro dia anterior.
const DIAS_SEM = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb']
const diaDaSemana = (d) => {
  const [a, m, dia] = String(d ?? '').split('-').map(Number)
  if (!a || !m || !dia) return dataCurta(d)
  return `${DIAS_SEM[new Date(a, m - 1, dia).getDay()]} ${String(dia).padStart(2, '0')}/${String(m).padStart(2, '0')}`
}
// Segunda-feira da semana daquele dia ('YYYY-MM-DD'). A Saidera acerta a taxa
// com os garçons por semana — e a lista de 30 dias só dava o total do mês.
const segundaDaSemana = (d) => {
  const [a, m, dia] = String(d ?? '').split('-').map(Number)
  const dt = new Date(a, m - 1, dia)
  dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7))
  return dt
}
const ddmm = (dt) => `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(2, '0')}`
function agruparPorSemana(dias) {
  const semanas = new Map()
  for (const d of dias ?? []) {
    const seg = segundaDaSemana(d.dia)
    const chave = seg.toDateString()
    if (!semanas.has(chave)) {
      const dom = new Date(seg); dom.setDate(seg.getDate() + 6)
      semanas.set(chave, { rotulo: `${ddmm(seg)} a ${ddmm(dom)}`, inicio: seg.getTime(), dias: [], contas: 0, taxa: 0, garcons: 0, loja: 0 })
    }
    const s = semanas.get(chave)
    s.dias.push(d)
    s.contas += Number(d.contas || 0)
    s.taxa += Number(d.taxa || 0)
    s.garcons += Number(d.garcons || 0)
    s.loja += Number(d.loja || 0)
  }
  return [...semanas.values()].sort((x, y) => y.inicio - x.inicio)
}
const FORMA_LABEL = { dinheiro: 'Dinheiro', pix: 'PIX', credito: 'Crédito', debito: 'Débito', cartao: 'Cartão', fiado: 'Fiado', dividido: 'Dividido', transferencia: 'Transferência' }

// O PIX que entrou pelo QR do Mercado Pago (mig 0193). Não é firula de tela: o
// dinheiro cai em lugar DIFERENTE do PIX na chave da loja — na conta do MP, com
// a comissão do split descontada. Quem confere o caixa com o extrato precisa
// enxergar essa separação, e ela já estava gravada, só não aparecia.
function cobrancasOnlinePagas(c) {
  return (c?.comanda_pix_cobrancas ?? []).filter(x => x?.status === 'pago')
}
function formaComOrigem(c) {
  const base = FORMA_LABEL[c?.forma_pagamento] ?? c?.forma_pagamento ?? '—'
  return cobrancasOnlinePagas(c).length > 0 ? `${base} online` : base
}
// Formas que dá pra escolher ao corrigir uma conta (o "dividido" não entra aqui).
const FORMAS_EDIT = [['dinheiro', 'Dinheiro'], ['pix', 'PIX'], ['credito', 'Crédito'], ['debito', 'Débito'], ['cartao', 'Cartão'], ['fiado', 'Fiado']]

function horaBR(iso) {
  return new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export default function PresencialHistorico() {
  const { profile, user, empresa } = useAuth()
  const empresaId = profile?.empresa_id
  // A MESMA tela serve o dono e o garçom. Pro garçom ela vira "Minhas mesas":
  // só as contas que ele atendeu, sem os controles de dono (corrigir forma de
  // pagamento, ligar cliente, mexer na comissão) e sem o ranking dos colegas —
  // quanto o outro vendeu não é assunto dele.
  const ehAdmin = profile?.perfil === 'admin' || profile?.perfil === 'super_admin'
  const meuId = user?.id

  const [comandas, setComandas] = useState([])
  // Dia escolhido no filtro (YYYY-MM-DD). Vazio = as últimas 100 contas, como sempre foi.
  const [dia, setDia] = useState('')
  const [carregandoDia, setCarregandoDia] = useState(false)
  const primeiraCargaDia = useRef(true)
  const [formaFiltro, setFormaFiltro] = useState('')   // '' = todas as formas
  const [garcons, setGarcons]   = useState({})  // { profile_id: nome }
  // { profile_id: perfil } — quem é ADM não divide o bolo (ver ehDaEquipe).
  const [perfis, setPerfis]     = useState({})
  const [entregas, setEntregas] = useState([])  // itens entregues hoje
  const [lancados, setLancados] = useState([])  // itens lançados hoje (mig 0187)
  const [fechadas, setFechadas] = useState([])  // contas fechadas hoje, por quem fechou
  const [pontosCfg, setPontosCfg] = useState({ lancar: 1, entregar: 1, fechar: 2 })
  const [rateioPct, setRateioPct] = useState(0)   // % da taxa que vira o bolo (mig 0188)
  // Item tirado da comanda e mesa cancelada, com nome e hora (mig 0320). A RLS
  // ja resolve quem ve o que: garcom so o dele, ADM a loja inteira.
  const [eventos, setEventos] = useState([])
  const [taxaDoDia, setTaxaDoDia] = useState(0)   // taxa de serviço arrecadada hoje na LOJA
  // O que cada um tem a receber somando os dias, até o dono pagar (mig 0230).
  const [acumulado, setAcumulado] = useState([])
  // Dia a dia de um garçom (mig 0236): id de quem está aberto e as linhas.
  const [extratoAberto, setExtratoAberto] = useState(null)
  const [extrato, setExtrato] = useState([])
  // Dia a dia da taxa da LOJA (mig 0237) — o outro lado da mesma conta.
  const [taxaDiasAberto, setTaxaDiasAberto] = useState(false)
  const [taxaDias, setTaxaDias] = useState([])
  const [pagando, setPagando]     = useState(null)
  const [acertosRecebidos, setAcertosRecebidos] = useState([])
  const [acertosPagos, setAcertosPagos] = useState([])   // ADM: o que já foi pago pra equipe
  // Quais blocos estão abertos. Nasce do que o aparelho lembra da última vez.
  const [secoes, setSecoes] = useState(() => {
    const ler = (id) => { try { return localStorage.getItem('hist_sec_' + id) === '1' } catch { return false } }
    return { ranking: ler('ranking'), receber: ler('receber'), pagos: ler('pagos'), gestos: ler('gestos') }
  })
  const [pagosAberto, setPagosAberto] = useState(null)   // garçom com o histórico aberto
  const [loading, setLoading]   = useState(true)
  const [aberta, setAberta]     = useState(null) // id da comanda expandida
  const [pickerComanda, setPickerComanda] = useState(null) // comanda em que se está ligando o cliente
  const [editandoForma, setEditandoForma] = useState(null) // id da comanda com o seletor de forma aberto
  // Comanda que está virando fiado e abriu o seletor de cliente só por causa
  // disso: ao escolher alguém, a troca de forma vai junto.
  const [fiadoPendente, setFiadoPendente] = useState(null)
  // Último acerto de cada garçom: { garcom_id: 'YYYY-MM-DD' }. Quem foi acertado
  // HOJE (ou depois) está zerado e não pontua no dia — ver `rankingTodos`.
  const [cortes, setCortes] = useState({})
  const [salvandoForma, setSalvandoForma] = useState(false)
  // Conta fechada com a janela de editar itens aberta, e a que está sendo
  // cancelada agora (mig 0426).
  const [editandoConta, setEditandoConta] = useState(null)
  const [cancelandoConta, setCancelandoConta] = useState(null)

  // ── Segunda via de uma conta já fechada ──────────────────────────────────
  //
  // A conta sai UMA vez, no fechamento. Se a térmica tinha caído do Bluetooth
  // naquele instante, o papel não saía — e a mesa já estava liberada, fora do
  // Salão. Não havia segunda via em lugar nenhum: o jeito era refazer a conta
  // na mão. Aconteceu na Saidera em 27/08/2026.
  //
  // Aqui vale pra qualquer conta de qualquer dia da lista, porque o histórico
  // já traz os itens (comanda_itens) junto.
  const [imprimindo, setImprimindo] = useState(null) // id da comanda saindo
  const [impMsg, setImpMsg] = useState(null)         // { id, texto }

  function dadosDaConta(c) {
    return {
      numeroMesa: c.numero_mesa,
      // Comanda de balcão sai como "COMANDA 07 · MARIA" no lugar de "MESA 7".
      rotulo: c.tipo === 'balcao' ? rotuloComanda(c) : null,
      itens: c.comanda_itens ?? [],
      subtotal: Number(c.subtotal || 0),
      taxa: Number(c.taxa_servico || 0),
      total: Number(c.total || 0),
      // A forma vem da comanda: é a que foi realmente cobrada (e pode ter sido
      // corrigida aqui mesmo, no "Trocar").
      formaPagamento: formaComOrigem(c),
      pagamentos: [],
      empresa: { nome: empresa?.nome || '' },
    }
  }

  // CONECTAR A TÉRMICA É UM TOQUE À PARTE (28/10/2026).
  //
  // O navegador só abre a lista de impressoras Bluetooth no instante de um toque
  // do usuário, e esse "aval" dura poucos segundos. A segunda via tentava
  // religar sozinha, depois abria um window.confirm — a pessoa lia, tocava em OK
  // e a lista NUNCA abria (o aval já tinha vencido), a conta caía na janela do
  // navegador, que no celular não imprime nada: "aperta e não sai" (Saidera).
  // Agora, sem térmica conectada no celular, a tela mostra um botão próprio: o
  // toque nele É o aval, e a conexão é a primeira coisa que acontece.
  async function conectarEImprimir(c) {
    setImprimindo(c.id)
    try {
      const bt = await import('../utils/imprimirBluetooth')
      await bt.conectarImpressoraCelular()
      const via = await bt.imprimirMesaSeConectada('conta', dadosDaConta(c))
      setImpMsg({ id: c.id, texto: via === 'filtrado'
        ? '⚠️ Este aparelho está marcado como impressora da COZINHA — conta sai na da frente.'
        : via ? '🧾 Segunda via enviada pra impressora.' : '⚠️ Conectei, mas não consegui imprimir. Tente de novo.' })
    } catch (e) {
      setImpMsg({ id: c.id, conectar: true, texto: '⚠️ ' + (e?.message || 'Não consegui conectar a impressora.') + ' Toque pra tentar de novo.' })
    }
    setImprimindo(null)
    setTimeout(() => setImpMsg(m => (m && !m.conectar ? null : m)), 6000)
  }

  const [reciboDe, setReciboDe] = useState(null) // { comanda, nome }

  async function gerarRecibo(c, quem) {
    setReciboDe(null)
    setImprimindo(c.id)
    setImpMsg(null)
    const rotulo = c.tipo === 'balcao' ? rotuloComanda(c) : `Mesa ${c.numero_mesa}`
    let via = false
    try {
      const { imprimirRecibo, dadosDoRecibo } = await import('../utils/imprimirRecibo')
      via = await imprimirRecibo(dadosDoRecibo({ empresa, comanda: c, quem: quem.trim(), rotulo }))
    } catch { via = false }
    setImprimindo(null)
    setImpMsg({ id: c.id, texto: via === 'ok' ? '🧾 Recibo enviado pra impressora.'
      : via === 'navegador' ? '🧾 Abri o recibo na janela de impressão — escolha a térmica.'
      : via === 'filtrado' ? '⚠️ Este aparelho é a impressora da COZINHA — o recibo sai na da frente.'
      : '⚠️ Sem impressora neste aparelho. Toque no Recibo pelo computador da loja ou conecte a térmica.' })
    setTimeout(() => setImpMsg(m => (m && m.id === c.id && !m.conectar ? null : m)), 12000)
  }

  async function imprimirSegundaVia(c) {
    setImprimindo(c.id)
    setImpMsg(null)
    const nomeLoja = empresa?.nome || ''
    const dados = dadosDaConta(c)
    // Térmica pareada neste aparelho primeiro (é o caso do celular do balcão);
    // senão o app FWC do PC. O navegador é o ÚLTIMO recurso, não o segundo:
    // a segunda via da conta é papel de térmica, e cair na janela do Chrome
    // sem nem tentar conectar a Bluetooth era o que fazia a loja dizer que o
    // botão "não vai pra impressora" (Saidera, 06/09/2026).
    let via = false
    let bt = null
    try { bt = await import('../utils/imprimirBluetooth') } catch { /* sem Bluetooth neste aparelho */ }
    // 'filtrado' = a Bluetooth existe e está conectada, mas ESTE aparelho está
    // marcado como impressora da cozinha. Não adianta tentar por outro caminho
    // (sairia via dupla) — o que faltava era DIZER isso. Antes a tela avisava
    // "enviada pra impressora" e não saía papel nenhum.
    if (bt) { try { via = await bt.imprimirMesaSeConectada('conta', dados) } catch { via = false } }

    // App Impressora FWC (PC da loja). `soApp: true`: aqui ele não pode cair no
    // navegador sozinho — quem decide isso é o passo seguinte.
    if (!via) via = await imprimirHtml(montarContaPresencialHtml(dados), nomeLoja, { soApp: true, origem: 'mesa' })

    // Nem térmica pareada nem app: se ESTE aparelho tem Bluetooth, oferece
    // parear agora. O clique no botão é o gesto do usuário que o navegador
    // exige pra abrir a lista de impressoras — por isso dá pra fazer aqui e
    // não num aviso depois.
    // Se o app FWC ESTÁ aberto e mesmo assim recusou, o problema é a config
    // dele (este PC não está marcado pra imprimir conta de mesa) — oferecer
    // Bluetooth aqui só confundiria quem está no PC da loja.
    const temApp = via ? false : await appFwcDisponivel()
    // Celular sem térmica conectada: o botão de conectar tem que ser um TOQUE
    // novo (ver conectarEImprimir). Não cai no navegador — lá nada imprime.
    const ehCelularAgora = aparelhoMovel()
    if (!via && !temApp && ehCelularAgora) {
      // Muita loja tem UMA térmica Bluetooth, ligada no celular do balcão: este
      // celular nem precisa dela. Carimba a comanda e quem está com a impressora
      // tira o papel (igual à pré-conta — mig 0333).
      const { error: erroPedido } = await supabase.from('comandas')
        .update({ segunda_via_pedida_em: new Date().toISOString() }).eq('id', c.id)
      setImprimindo(null)
      setImpMsg({ id: c.id, conectar: !!(bt && navigator.bluetooth),
        texto: erroPedido
          ? '⚠️ Não consegui pedir a segunda via. Tente de novo.'
          : '🧾 Pedi a segunda via na impressora da loja — pode ir buscar o papel.'
            + (bt && navigator.bluetooth ? ' (Se a impressora estiver neste celular, conecte abaixo.)' : '') })
      setTimeout(() => setImpMsg(m => (m && m.id === c.id ? null : m)), 20000)
      return
    }
    let ofereceu = false
    if (!via && !temApp && bt && typeof navigator !== 'undefined' && navigator.bluetooth) {
      ofereceu = true
      const querConectar = window.confirm(
        'A térmica não está conectada neste aparelho.' + '\n\n'
        + 'Conectar agora pra sair na impressora? (Cancelar imprime pelo navegador.)'
      )
      if (querConectar) {
        try {
          await bt.conectarImpressoraCelular()
          via = await bt.imprimirMesaSeConectada('conta', dados)
        } catch { via = false }
      }
    }

    // Último recurso mesmo: janela de impressão do navegador.
    if (!via) via = await imprimirHtml(montarContaPresencialHtml(dados), nomeLoja, { soApp: false, origem: 'mesa' })

    const texto = via === 'filtrado'
      ? '⚠️ Este aparelho está marcado como impressora da COZINHA — conta sai na da frente.'
      : via === 'navegador'
        ? (temApp
          ? '⚠️ O app FWC está aberto mas recusou: confira em "O que este PC imprime" se Mesa/Salão está ligado. Abri pelo navegador.'
          : ofereceu
            ? '🖨️ Térmica não conectada — abri a impressão pelo navegador.'
            : '🖨️ Sem térmica neste aparelho (app FWC fechado?) — abri pelo navegador.')
        : via
          ? '🧾 Segunda via enviada pra impressora.'
          : '⚠️ Não achei impressora neste aparelho.'
    setImprimindo(null)
    setImpMsg({ id: c.id, texto })
    setTimeout(() => setImpMsg(null), 6000)
  }

  // Corrige a forma de pagamento de uma conta já fechada (lançou errado e fechou).
  //
  // FIADO SEM CLIENTE NÃO EXISTE: é dívida de alguém, tem que ter dono. Antes a
  // tela só avisava isso num textinho embaixo e deixava trocar assim mesmo — a
  // conta virava fiado de ninguém e sumia do "quem está devendo". Agora, se a
  // conta ainda não tem cliente, o seletor abre ANTES e a troca só acontece
  // depois que alguém for escolhido (ver `ligarCliente`).
  async function trocarForma(comanda, forma) {
    if (forma === comanda.forma_pagamento) { setEditandoForma(null); return }
    if (forma === 'fiado' && !comanda.cliente) {
      setFiadoPendente(comanda.id)
      setPickerComanda(comanda)
      return
    }
    setSalvandoForma(true)
    const { error } = await supabase.rpc('alterar_forma_pagamento_comanda', {
      p_comanda_id: comanda.id, p_forma: forma,
    })
    setSalvandoForma(false)
    setEditandoForma(null)
    if (error) { window.alert('Não deu pra trocar a forma: ' + error.message); return }
    setComandas(prev => prev.map(c => c.id === comanda.id ? { ...c, forma_pagamento: forma } : c))
  }

  // Liga (ou tira) um cliente a uma conta já fechada. Propaga pra venda no banco.
  async function ligarCliente(comanda, cliente) {
    const viraFiado = fiadoPendente === comanda.id && !!cliente
    const { error } = await supabase.rpc('vincular_cliente_comanda', {
      p_comanda_id: comanda.id, p_cliente_id: cliente?.id ?? null,
    })
    setPickerComanda(null)
    setFiadoPendente(null)
    if (error) { window.alert(recadoDeErro(error, 'ligar o cliente')); return }
    setComandas(prev => prev.map(c => c.id === comanda.id
      ? { ...c, cliente: cliente ? { id: cliente.id, nome: cliente.nome, telefone: cliente.telefone } : null }
      : c))

    // Veio da troca pra fiado: agora que a conta tem dono, completa a mudança.
    // Só aqui, e não antes, pra não existir nem por um instante um fiado órfão.
    if (!viraFiado) return
    setSalvandoForma(true)
    const r = await supabase.rpc('alterar_forma_pagamento_comanda', {
      p_comanda_id: comanda.id, p_forma: 'fiado',
    })
    setSalvandoForma(false)
    setEditandoForma(null)
    if (r.error) {
      window.alert('O cliente foi ligado, mas não deu pra marcar como fiado: ' + r.error.message)
      return
    }
    setComandas(prev => prev.map(c => c.id === comanda.id ? { ...c, forma_pagamento: 'fiado' } : c))
  }

  // Relê UMA conta depois de editar: itens, total e forma mudaram no banco.
  async function recarregarConta(id) {
    const { data } = await supabase.from('comandas')
      .select('*, comanda_itens(*), cliente:clientes(id, nome, telefone), comanda_pix_cobrancas(id, mp_payment_id, valor, status)')
      .eq('id', id).maybeSingle()
    setComandas(prev => (data && data.status === 'fechada')
      ? prev.map(c => c.id === id ? data : c)
      : prev.filter(c => c.id !== id))
  }

  // CANCELAR A CONTA INTEIRA (mig 0426). O dinheiro que entrou é estornado no
  // caixa de HOJE, o estoque volta e a venda sai do faturamento. A conta some
  // daqui e fica registrada em "Cancelamentos e itens removidos".
  async function cancelarConta(c) {
    const rot = c.numero_mesa ? rotuloComanda(c) : 'Balcão'
    const ok = window.confirm(
      `Cancelar a conta ${rot} de ${fmt(c.total)}?` + '\n\n'
      + (c.forma_pagamento === 'fiado'
        ? 'A dívida sai do fiado do cliente e o estoque volta.'
        : `O valor sai do caixa de HOJE como devolução (${FORMA_LABEL[c.forma_pagamento] ?? c.forma_pagamento}) e o estoque volta.`)
      + '\n\nIsso não tem volta.'
    )
    if (!ok) return
    const motivo = window.prompt('Motivo do cancelamento (ex.: lançou errado, cliente devolveu):', '')
    if (motivo === null) return
    setCancelandoConta(c.id)
    const { data, error } = await supabase.rpc('cancelar_conta_fechada', { p_comanda_id: c.id, p_motivo: motivo.trim() || null })
    setCancelandoConta(null)
    if (error) { window.alert('Não deu pra cancelar: ' + error.message); return }
    setComandas(prev => prev.filter(x => x.id !== c.id))
    setAberta(null)
    window.alert(Number(data?.estornado || 0) !== 0
      ? `Conta cancelada. ${fmt(data.estornado)} saiu do caixa de hoje como devolução.`
      : 'Conta cancelada.')
  }

  useEffect(() => {
    if (!empresaId) return
    const inicioHoje = new Date(); inicioHoje.setHours(0, 0, 0, 0)
    // Antes eu filtrava no banco por `garcom_id` (quem ABRIU a mesa) e achei que
    // estava economizando dados. Estava, e estava errado: o ranking conta gesto
    // por gesto, então o garçom que entregou dez itens numa mesa que outro abriu
    // não via essa mesa em lugar nenhum — e a comissão dela sumia da vista dele.
    // Agora vem tudo e a tela separa o que é dele (participouDaConta).
    const qComandas = supabase.from('comandas')
      // As cobranças do Mercado Pago vêm junto: é o que separa o PIX ONLINE
      // (dinheiro na conta do MP, com a comissão do split) do PIX na chave da
      // loja. Os dois estavam escritos só "PIX" e caíam no mesmo balaio na hora
      // de conferir o caixa com o extrato.
      .select('*, comanda_itens(*), cliente:clientes(id, nome, telefone), comanda_pix_cobrancas(id, mp_payment_id, valor, status)')
      .eq('empresa_id', empresaId)
      .eq('status', 'fechada')

    Promise.all([
      qComandas.order('fechada_at', { ascending: false }).limit(100),
      supabase.from('profiles').select('id, nome, perfil').eq('empresa_id', empresaId),
      supabase.from('comanda_itens')
        .select('entregue_por, preco_unitario, quantidade, entregue_at')
        .eq('empresa_id', empresaId)
        .eq('status', 'entregue')
        .not('entregue_por', 'is', null)
        .gte('entregue_at', inicioHoje.toISOString()),
      supabase.from('empresas').select('rateio_taxa_pct, pontos_garcom').eq('id', empresaId).single(),
      // Quem LANÇOU cada item hoje (mig 0187)
      supabase.from('comanda_itens')
        .select('lancado_por, preco_unitario, quantidade, created_at')
        .eq('empresa_id', empresaId)
        .not('lancado_por', 'is', null)
        .gte('created_at', inicioHoje.toISOString()),
      // Quem FECHOU cada conta hoje (mig 0187)
      supabase.from('comandas')
        .select('fechada_por, fechada_por_em')
        .eq('empresa_id', empresaId)
        .not('fechada_por', 'is', null)
        .gte('fechada_por_em', inicioHoje.toISOString()),
      // Taxa arrecadada hoje na LOJA INTEIRA — é ela que forma o bolo. Consulta
      // à parte de propósito: a lista de contas é limitada a 100 e filtrada por
      // garçom, então somar a taxa a partir dela daria um bolo menor que o real.
      supabase.from('comandas')
        .select('taxa_servico')
        .eq('empresa_id', empresaId)
        .eq('status', 'fechada')
        .gte('fechada_at', inicioHoje.toISOString()),
    ]).then(([cs, gs, es, emp, ls, fs, tx]) => {
      const todas = cs.data ?? []
      // Conta em que ELE encostou: abriu, lançou, entregou ou fechou.
      const participouDaConta = (c) => c.garcom_id === meuId
        || c.fechada_por === meuId
        || (c.comanda_itens ?? []).some(i => i.entregue_por === meuId || i.lancado_por === meuId)
      setComandas(ehAdmin ? todas : todas.filter(participouDaConta))
      setGarcons(Object.fromEntries((gs.data ?? []).map(p => [p.id, p.nome])))
      setPerfis(Object.fromEntries((gs.data ?? []).map(p => [p.id, p.perfil])))
      setEntregas(es.data ?? [])
      setLancados(ls.data ?? [])
      setFechadas(fs.data ?? [])
      setRateioPct(Number(emp.data?.rateio_taxa_pct ?? 0))
      setTaxaDoDia((tx.data ?? []).reduce((acc, c) => acc + Number(c.taxa_servico || 0), 0))
      const pc = emp.data?.pontos_garcom
      if (pc) setPontosCfg({ lancar: Number(pc.lancar ?? 1), entregar: Number(pc.entregar ?? 1), fechar: Number(pc.fechar ?? 2) })
      setLoading(false)
    })
    supabase.from('comanda_eventos')
      .select('id')
      .eq('empresa_id', empresaId)
      .order('quando', { ascending: false })
      .limit(200)
      .then(({ data }) => setEventos(data ?? []))

    carregarAcumulado()
    // Corte de cada garçom. A RLS já limita à loja. Guardo só o maior `ate_dia`
    // de cada um — é ele que diz a partir de quando os gestos voltam a valer.
    supabase.from('garcom_acertos')
      .select('garcom_id, ate_dia, pago_em')
      .then(({ data }) => {
        const m = {}
        for (const a of data ?? []) {
          const at = m[a.garcom_id]
          if (!at || a.ate_dia > at.ate_dia || (a.ate_dia === at.ate_dia && a.pago_em > at.pago_em)) m[a.garcom_id] = a
        }
        setCortes(m)
      })
    if (ehAdmin) {
      // O dono via só o que FALTA pagar. Pra conferir quanto já saiu ele tinha
      // que entrar na conta de cada garçom (Saidera, 27/09).
      supabase.from('garcom_acertos')
        .select('id, garcom_id, ate_dia, valor, pontos, pago_em')
        .order('pago_em', { ascending: false })
        .limit(60)
        .then(({ data }) => setAcertosPagos((data ?? []).filter(a => Number(a.valor || 0) > 0)))
    }
    if (!ehAdmin && meuId) {
      // A coluna do pagamento é `pago_em` (mig 0230) — pedindo `created_at`,
      // que não existe, a consulta voltava com erro e a lista chegava vazia: o
      // garçom via o que fez e o que tem a receber, e NUNCA o que já recebeu
      // (Saidera, 27/09).
      supabase.from('garcom_acertos')
        .select('id, ate_dia, valor, pontos, pago_em')
        .eq('garcom_id', meuId)
        .order('pago_em', { ascending: false })
        .limit(20)
        .then(({ data }) => setAcertosRecebidos((data ?? []).filter(a => Number(a.valor || 0) > 0)))
    }
  }, [empresaId, ehAdmin, meuId]) // eslint-disable-line react-hooks/exhaustive-deps

  // O acumulado é conta de vários dias, cada um com o bolo dele — quem faz é o
  // banco (mig 0230), não a tela. O garçom só enxerga a linha dele: a RLS de
  // profiles não é o assunto aqui, mas o ranking de dinheiro do colega é dele.
  // BLOCOS QUE ABREM E FECHAM.
  //
  // A tela junta três assuntos — o dia, a comissão da equipe e a lista de contas
  // — e virou uma rolagem sem fim (pedido do Wilde, 27/09). Cada bloco pesado
  // agora é uma barra: começa fechada, mostra o número que importa do lado e
  // abre no toque. O aparelho lembra o que ficou aberto, porque quem paga
  // garçom toda semana quer aquele bloco já aberto na próxima vez.
  function lembrarSecao(e) {
    const el = e.currentTarget
    const id = el.dataset.sec
    setSecoes(prev => (prev[id] === el.open ? prev : { ...prev, [id]: el.open }))
    try { localStorage.setItem('hist_sec_' + id, el.open ? '1' : '0') } catch { /* ignora */ }
  }

  async function carregarAcumulado() {
    const { data, error } = await supabase.rpc('acumulado_garcons')
    if (error) return
    // Quem está zerado não entra: garçom que nunca trabalhou (ou que já
    // recebeu tudo) só enchia a lista de linhas em R$ 0,00, e o dono lia isso
    // como "tem gente esperando pagamento" (Saidera, 27/09).
    const lista = (data ?? [])
      .filter(a => ehAdmin || a.garcom_id === meuId)
      .filter(a => Number(a.valor || 0) > 0 || Number(a.pontos || 0) > 0)
    setAcumulado(lista)
  }

  /**
   * Abre (ou fecha) o dia a dia de um garçom.
   *
   * O acumulado é um número só, e número só o garçom tem que aceitar de olhos
   * fechados. Aqui ele vê cada dia com o bolo daquele dia — e a soma das linhas
   * bate com o total de cima, que é o ponto: dá pra conferir a semana antes de
   * receber. A conta é do banco (mig 0236), a mesma do acumulado.
   */
  async function abrirExtrato(garcomId) {
    if (extratoAberto === garcomId) { setExtratoAberto(null); return }
    setExtratoAberto(garcomId)
    setExtrato('carregando')
    const { data, error } = await supabase.rpc('extrato_garcom', { p_garcom: garcomId })
    setExtrato(error ? [] : (data ?? []))
  }

  // Marca que o dono acertou com o garçom: daqui pra frente a conta dele
  // recomeça no dia seguinte. Não mexe no caixa — quem paga é o dono, no
  // dinheiro dele, e lançar isso como despesa é outra decisão.
  async function pagarGarcom(a) {
    const ok = window.confirm(
      `Confirmar que você pagou ${fmt(a.valor)} pra ${a.nome}?\n\n`
      + `São ${a.pontos} pontos, de ${dataCurta(a.desde)} até hoje.\n\n`
      + 'A conta dele volta pro zero a partir de amanhã. Isto não mexe no caixa.')
    if (!ok) return
    setPagando(a.garcom_id)
    const { error } = await supabase.from('garcom_acertos').insert({
      empresa_id: empresaId,
      garcom_id: a.garcom_id,
      ate_dia: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Fortaleza' }),
      valor: Number(a.valor) || 0,
      pontos: Number(a.pontos) || 0,
      pago_por: meuId,
    })
    setPagando(null)
    if (error) { window.alert('Não consegui registrar o pagamento: ' + error.message); return }
    await carregarAcumulado()
  }

  /**
   * O dia a dia da taxa da loja. Mesmo motivo do extrato do garçom: o card de
   * cima mostra hoje, e hoje some à meia-noite. O dono precisa do histórico pra
   * saber quanto entrou de taxa na semana e quanto dela saiu da mão dele.
   */
  async function abrirTaxaDias() {
    if (taxaDiasAberto) { setTaxaDiasAberto(false); return }
    setTaxaDiasAberto(true)
    setTaxaDias('carregando')
    const { data, error } = await supabase.rpc('taxa_servico_dias', { p_dias: 30 })
    setTaxaDias(error ? [] : (data ?? []))
  }

  async function salvarPontos(campo, valor) {
    const n = Math.max(0, Math.min(99, Number(valor) || 0))
    const novo = { ...pontosCfg, [campo]: n }
    setPontosCfg(novo)
    await supabase.from('empresas').update({ pontos_garcom: novo }).eq('id', empresaId)
  }

  async function salvarRateio(v) {
    const n = Math.max(0, Math.min(100, Number(v) || 0))
    setRateioPct(n)
    await supabase.from('empresas').update({ rateio_taxa_pct: n }).eq('id', empresaId)
  }

  // Ranking do dia por PONTOS (mig 0187).
  //
  // Antes contava só entrega. O ranking por "dono da mesa" (quem abriu) foi
  // descartado de propósito: ele obriga o garçom a carregar aquela mesa até o
  // fim pra levar o crédito, e cria o "não mexe na minha mesa" que trava o
  // salão. Contando gesto por gesto, qualquer um atende qualquer mesa.
  const rankingTodos = useMemo(() => {
    // QUEM FOI ACERTADO HOJE NÃO PONTUA HOJE.
    //
    // O acerto fecha o período: do `ate_dia` pra trás está tudo quitado (ou
    // zerado, como no caso de garçom novo que treinou na tela). O acumulado do
    // dono já respeitava isso; este placar do dia não, e aí o garçom zerado
    // continuava vendo "seus pontos hoje: 30" e o dono via zero — duas verdades
    // na mesma loja. Também é certo tirar do bolo: quem não recebe pelo dia não
    // pode diluir o rateio de quem recebe.
    //
    // Mas só vale até o HORÁRIO do acerto: turno que vira a madrugada é acertado
    // às 00:27 com o salão ainda rolando, e o que vem depois ainda não foi pago
    // (Saidera, 08/10: o placar inteiro sumiu e 288 pontos ficaram sem aparecer).
    const hojeStr = new Date().toLocaleDateString('en-CA')  // YYYY-MM-DD local
    const vale = (id, ts) => {
      const c = cortes[id]
      if (!c || c.ate_dia < hojeStr) return true
      if (c.ate_dia > hojeStr) return false
      return !!ts && new Date(ts) > new Date(c.pago_em)
    }
    const map = {}
    const linha = (k) => (map[k] ??= { id: k, lancou: 0, entregou: 0, fechou: 0, valor: 0 })
    for (const it of lancados) if (vale(it.lancado_por, it.created_at)) linha(it.lancado_por).lancou += it.quantidade
    for (const it of entregas) {
      if (!vale(it.entregue_por, it.entregue_at)) continue
      const l = linha(it.entregue_por)
      l.entregou += it.quantidade
      l.valor += Number(it.preco_unitario) * it.quantidade   // base da comissão em R$
    }
    for (const c of fechadas) if (vale(c.fechada_por, c.fechada_por_em)) linha(c.fechada_por).fechou += 1
    return Object.values(map).map(r => ({
      ...r,
      pontos: r.lancou * pontosCfg.lancar + r.entregou * pontosCfg.entregar + r.fechou * pontosCfg.fechar,
    })).filter(r => r.pontos > 0)
      .sort((a, b) => b.pontos - a.pontos)
  }, [lancados, entregas, fechadas, pontosCfg, cortes])

  // O bolo do dia e quanto vale cada ponto. O total de pontos é o de TODOS os
  // garçons, inclusive quando a tela mostra só um: o ponto do garçom vale menos
  // no dia em que a equipe inteira trabalhou mais, e é isso que segura o bolo.
  const bolo = taxaDoDia * (Number(rateioPct) || 0) / 100
  // O ADM não divide o bolo (decisão do Wilde, 02/09/2026). Na Saidera é a conta
  // da loja que fecha quase toda conta — o garçom faz a pré-conta e ela recebe —
  // então ela levava os 2 pontos do "fechar" em cima de cada mesa e ficava com a
  // maior pontuação do dia: 44% do bolo dos garçons ia pra ela. Ela continua no
  // ranking (é bom ver o movimento), só não entra na divisão.
  const ehDaEquipe = (id) => {
    const p = perfis[id]
    return p !== 'admin' && p !== 'super_admin'
  }
  const pontosDaLoja = rankingTodos.reduce((s, r) => s + (ehDaEquipe(r.id) ? r.pontos : 0), 0)
  const valorPorPonto = pontosDaLoja > 0 ? bolo / pontosDaLoja : 0
  const ganhoDe = (r) => (ehDaEquipe(r.id) ? r.pontos * valorPorPonto : 0)

  const ranking = useMemo(
    () => (ehAdmin ? rankingTodos : rankingTodos.filter(r => r.id === meuId)),
    [rankingTodos, ehAdmin, meuId])

  // Filtro por data: busca as contas fechadas do dia escolhido (até 500) e troca a
  // lista. Limpar o campo volta às últimas 100. A 1ª execução não faz nada: a
  // carga normal da tela já trouxe a lista.
  useEffect(() => {
    if (primeiraCargaDia.current) { primeiraCargaDia.current = false; return }
    if (!empresaId) return
    let cancelado = false
    setCarregandoDia(true)
    let q = supabase.from('comandas')
      .select('*, comanda_itens(*), cliente:clientes(id, nome, telefone), comanda_pix_cobrancas(id, mp_payment_id, valor, status)')
      .eq('empresa_id', empresaId)
      .eq('status', 'fechada')
    if (dia) {
      const ini = new Date(`${dia}T00:00:00`)
      const fim = new Date(ini); fim.setDate(fim.getDate() + 1)
      q = q.gte('fechada_at', ini.toISOString()).lt('fechada_at', fim.toISOString())
    }
    q.order('fechada_at', { ascending: false }).limit(dia ? 500 : 100).then(({ data, error }) => {
      if (cancelado) return
      setCarregandoDia(false)
      if (error) { window.alert('Não consegui buscar esse dia: ' + error.message); return }
      const todas = data ?? []
      const participou = (c) => c.garcom_id === meuId
        || c.fechada_por === meuId
        || (c.comanda_itens ?? []).some(i => i.entregue_por === meuId || i.lancado_por === meuId)
      setComandas(ehAdmin ? todas : todas.filter(participou))
    })
    return () => { cancelado = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dia])

  // Formas que existem na lista carregada (é o que o filtro oferece) e a lista já filtrada.
  const formasNaLista = useMemo(() => {
    const ids = [...new Set(comandas.map(c => c.forma_pagamento).filter(Boolean))]
    return ids.map(id => [id, FORMA_LABEL[id] ?? id]).sort((a, b) => a[1].localeCompare(b[1], 'pt-BR'))
  }, [comandas])
  const comandasFiltradas = useMemo(
    () => (formaFiltro ? comandas.filter(c => c.forma_pagamento === formaFiltro) : comandas),
    [comandas, formaFiltro])

  // Resumo do dia (hoje, ou o dia escolhido no filtro; respeita a forma escolhida)
  const resumoHoje = useMemo(() => {
    const alvo = (dia ? new Date(`${dia}T00:00:00`) : new Date()).toDateString()
    const doDia = comandasFiltradas.filter(c => c.fechada_at && new Date(c.fechada_at).toDateString() === alvo)
    return {
      qtd: doDia.length,
      total: doDia.reduce((s, c) => s + Number(c.total || 0), 0),
    }
  }, [comandasFiltradas, dia])
  const rotuloDia = dia ? new Date(`${dia}T00:00:00`).toLocaleDateString('pt-BR') : 'hoje'

  // Pontos que ELE fez nesta mesa. Não dá pra mostrar R$ por mesa: o bolo é
  // do DIA e o valor do ponto só existe depois que o dia fecha — quanto mais a
  // equipe trabalhar, menos vale o ponto. Mostrar um R$ por mesa seria um
  // número que muda sozinho até o fim do expediente.
  const pontosNaConta = (c) => {
    const itens = c.comanda_itens ?? []
    const meu = (id) => ehAdmin || id === meuId
    let p = 0
    for (const i of itens) {
      if (i.lancado_por && meu(i.lancado_por)) p += i.quantidade * pontosCfg.lancar
      if (i.entregue_por && meu(i.entregue_por)) p += i.quantidade * pontosCfg.entregar
    }
    if (c.fechada_por && meu(c.fechada_por)) p += pontosCfg.fechar
    return p
  }

  // O que ele leva hoje: os pontos dele vezes o valor do ponto.
  const meuGanhoHoje = rankingTodos
    .filter(r => r.id === meuId)
    .reduce((s, r) => s + ganhoDe(r), 0)

  if (loading) return <div className="page"><p>Carregando...</p></div>

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <p style={{ margin: 0, fontSize: 13 }}>
            <Link to={ehAdmin ? '/pedidos-delivery' : '/presencial/salao'} style={{ color: 'var(--primary)' }}>
              {ehAdmin ? '← Vendas' : '← Salão'}
            </Link>
          </p>
          <h1>{ehAdmin ? 'Vendas salão' : 'Minhas mesas'}</h1>
          <p className="page-subtitle">
            {ehAdmin ? 'Contas fechadas do salão.' : 'As mesas que você atendeu e já foram fechadas.'}
          </p>
        </div>
      </div>

      {/* Resumo de hoje — dois blocos de largura igual, pra caber lado a lado
          na tela do celular em vez de um empurrar o outro pra baixo. */}
      <div style={{ marginBottom: 12, display: 'flex', gap: 10 }}>
        <div className="card" style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.3 }}>
            {ehAdmin ? 'Contas fechadas' : 'Mesas fechadas'} {dia ? `em ${rotuloDia}` : 'hoje'}
          </div>
          <div style={{ fontSize: 26, fontWeight: 800, marginTop: 2 }}>{resumoHoje.qtd}</div>
        </div>
        <div className="card" style={{ flex: 1, minWidth: 0 }}>
          {/* Pro dono, o que entrou. Pro garçom, o que É DELE — mostrar o total
              das mesas pra ele daria a impressão errada de que aquele dinheiro
              é o ganho dele. */}
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.3 }}>
            {ehAdmin ? `Recebido ${dia ? `em ${rotuloDia}` : 'hoje'} (com a taxa)` : 'Você ganhou hoje'}
          </div>
          <div style={{ fontSize: 21, fontWeight: 800, marginTop: 2, color: 'var(--success)', overflowWrap: 'anywhere' }}>
            {fmt(ehAdmin ? resumoHoje.total : meuGanhoHoje)}
          </div>
        </div>
      </div>

      {/* A taxa de serviço tinha um lugar só: escondida dentro da frase do bolo,
          e só quando o rateio estava ligado. É o número que o dono precisa pra
          saber quanto entrou de taxa e quanto dela sai da mão dele. */}
      {ehAdmin && taxaDoDia > 0 && (
        <div className="card" style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Taxa de serviço arrecadada hoje</span>
            <strong style={{ fontSize: 22 }}>{fmt(taxaDoDia)}</strong>
          </div>
          {Number(rateioPct) > 0 ? (
            <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border)', display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13 }}>
                <span style={{ color: 'var(--text-muted)' }}>Vai pros garçons ({rateioPct}%)</span>
                <strong style={{ color: 'var(--success)', whiteSpace: 'nowrap' }}>{fmt(bolo)}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13 }}>
                <span style={{ color: 'var(--text-muted)' }}>Fica com a loja</span>
                <strong style={{ whiteSpace: 'nowrap' }}>{fmt(taxaDoDia - bolo)}</strong>
              </div>
            </div>
          ) : (
            <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.45 }}>
              Tudo fica com a loja. Pra repassar uma parte pros garçons, defina a fatia
              logo abaixo, em <strong>Quanto vale cada gesto</strong>.
            </div>
          )}

          {/* O outro lado da conta do garçom. Ele vê o dia a dia do que tem a
              receber; o dono precisa ver o dia a dia do que a loja arrecadou —
              senão o número da véspera some à meia-noite e não volta. */}
          <button type="button" onClick={abrirTaxaDias}
            style={{
              marginTop: 10, padding: 0, border: 'none', background: 'none', cursor: 'pointer',
              color: 'var(--primary)', fontSize: 12.5, fontWeight: 700,
            }}>
            {taxaDiasAberto ? '▲ esconder os outros dias' : '▼ ver os outros dias'}
          </button>

          {taxaDiasAberto && (
            <div style={{
              marginTop: 8, padding: '10px 12px', borderRadius: 10,
              background: 'var(--surface-hover)', border: '1px solid var(--border)',
            }}>
              {taxaDias === 'carregando' ? (
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Somando os dias…</div>
              ) : !taxaDias?.length ? (
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Nenhuma taxa arrecadada nos últimos 30 dias.</div>
              ) : (
                <>
                  <div style={{ display: 'flex', fontSize: 10.5, color: 'var(--text-muted)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: .4, paddingBottom: 6 }}>
                    <span style={{ flex: 1 }}>Dia</span>
                    <span style={{ width: 78, textAlign: 'right' }}>Taxa</span>
                    <span style={{ width: 78, textAlign: 'right' }}>Garçons</span>
                    <span style={{ width: 78, textAlign: 'right' }}>Loja</span>
                  </div>
                  {agruparPorSemana(taxaDias).map(s => (
                    <div key={s.inicio} style={{ marginTop: 6 }}>
                      {/* Total da semana: é o número do acerto com os garçons. */}
                      <div style={{
                        display: 'flex', alignItems: 'baseline', padding: '8px 8px', borderRadius: 8,
                        background: 'rgba(124,58,237,.10)', border: '1px solid rgba(124,58,237,.30)',
                        fontSize: 12.5, fontWeight: 800,
                      }}>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          Semana {s.rotulo}
                          <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}> · {s.contas} conta(s)</span>
                        </span>
                        <span style={{ width: 78, textAlign: 'right' }}>{fmt(s.taxa)}</span>
                        <span style={{ width: 78, textAlign: 'right', color: 'var(--success)' }}>{fmt(s.garcons)}</span>
                        <span style={{ width: 78, textAlign: 'right' }}>{fmt(s.loja)}</span>
                      </div>
                      {s.dias.map(d => (
                        <div key={d.dia} style={{
                          display: 'flex', alignItems: 'baseline', padding: '7px 8px',
                          borderTop: '1px dashed var(--border)', fontSize: 12.5,
                        }}>
                          <span style={{ flex: 1, minWidth: 0 }}>
                            <strong>{diaDaSemana(d.dia)}</strong>
                            <span style={{ color: 'var(--text-muted)' }}> · {d.contas} conta(s)</span>
                          </span>
                          <span style={{ width: 78, textAlign: 'right' }}>{fmt(d.taxa)}</span>
                          <span style={{ width: 78, textAlign: 'right', color: 'var(--success)' }}>{fmt(d.garcons)}</span>
                          <span style={{ width: 78, textAlign: 'right', fontWeight: 700 }}>{fmt(d.loja)}</span>
                        </div>
                      ))}
                    </div>
                  ))}
                  <div style={{
                    display: 'flex', marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)',
                    fontSize: 12.5, fontWeight: 800,
                  }}>
                    <span style={{ flex: 1 }}>Total dos {taxaDias.length} dia(s)</span>
                    <span style={{ width: 78, textAlign: 'right' }}>{fmt(taxaDias.reduce((s, d) => s + Number(d.taxa || 0), 0))}</span>
                    <span style={{ width: 78, textAlign: 'right', color: 'var(--success)' }}>{fmt(taxaDias.reduce((s, d) => s + Number(d.garcons || 0), 0))}</span>
                    <span style={{ width: 78, textAlign: 'right' }}>{fmt(taxaDias.reduce((s, d) => s + Number(d.loja || 0), 0))}</span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 8, lineHeight: 1.45 }}>
                    Últimos 30 dias, contando só os dias que tiveram taxa, separados por semana
                    (segunda a domingo). A coluna
                    <strong> Garçons</strong> é o bolo daquele dia — o mesmo que aparece no
                    dia a dia de cada um.
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Pontos do dia (mig 0187).
          Era uma tabela de 5 colunas — no celular virava um amontoado de números
          espremidos. Agora o garçom vê um cartão com o número dele grande e três
          blocos, e o dono vê uma lista de linhas, sem tabela. */}
      {ranking.length > 0 && (() => {
        const temBolo = bolo > 0 && pontosDaLoja > 0

        const bloco = (n, lbl, icone) => (
          <div key={lbl} style={{
            flex: 1, minWidth: 0, textAlign: 'center', padding: '10px 4px',
            borderRadius: 10, background: 'var(--surface-hover)', border: '1px solid var(--border)',
          }}>
            <div style={{ fontSize: 19, fontWeight: 800, lineHeight: 1.1 }}>{n}</div>
            <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2, whiteSpace: 'nowrap' }}>{icone} {lbl}</div>
          </div>
        )

        return (
          <div style={{ marginBottom: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {/* ── Garçom: o número dele, grande ── */}
            {!ehAdmin && ranking.map(r => (
              <div key={r.id} className="card" style={{ textAlign: 'center' }}>
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Seus pontos hoje</div>
                <div style={{ fontSize: 46, fontWeight: 900, lineHeight: 1.05, color: 'var(--primary)' }}>{r.pontos}</div>
                <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                  {bloco(r.lancou, 'lançou', '✍️')}
                  {bloco(r.entregou, 'entregou', '🍽️')}
                  {bloco(r.fechou, 'fechou', '🧾')}
                </div>
                {temBolo && (
                  <div style={{
                    marginTop: 12, padding: '10px 12px', borderRadius: 10, display: 'flex',
                    alignItems: 'center', justifyContent: 'space-between', gap: 8,
                    background: 'rgba(16,185,129,.10)', border: '1px solid rgba(16,185,129,.35)',
                  }}>
                    <span style={{ fontSize: 12.5, color: 'var(--text-muted)', textAlign: 'left' }}>
                      {r.pontos} pontos × {fmt(valorPorPonto)} por ponto
                    </span>
                    <strong style={{ fontSize: 19, color: 'var(--success)', whiteSpace: 'nowrap' }}>{fmt(ganhoDe(r))}</strong>
                  </div>
                )}
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 10, lineHeight: 1.5 }}>
                  Lançar item vale {pontosCfg.lancar}, entregar vale {pontosCfg.entregar} e fechar conta
                  vale {pontosCfg.fechar}.
                  {temBolo && (
                    <> A loja separa {rateioPct}% da taxa de serviço do dia ({fmt(bolo)} até agora) e divide
                    entre todos pelos pontos. Hoje a equipe fez {pontosDaLoja} pontos, então cada ponto
                    está valendo {fmt(valorPorPonto)} — esse valor muda até o fim do expediente.</>
                  )}
                </div>
              </div>
            ))}

            {/* ── Dono: lista, uma linha por garçom ── */}
            {ehAdmin && (
              <details className="card hist-dobravel" data-sec="ranking" onToggle={lembrarSecao} open={secoes.ranking}>
                <summary className="hist-sec">
                  <span className="hist-sec-titulo">🏆 Pontos por garçom (hoje)</span>
                  <span className="hist-sec-resumo">{`${pontosDaLoja} pontos da equipe`}</span>
                </summary>
                <p style={{ fontSize: 11.5, color: 'var(--text-muted)', margin: '0 0 12px', lineHeight: 1.45 }}>
                  Conta gesto por gesto, não mesa por mesa — assim qualquer um atende qualquer mesa
                  sem perder o crédito do que fez.
                </p>

                {ranking.map((r, i) => (
                  <div key={r.id} style={{
                    display: 'flex', alignItems: 'center', gap: 10, padding: '11px 0',
                    borderTop: i === 0 ? 'none' : '1px solid var(--border)',
                  }}>
                    <span style={{ fontSize: 17, width: 26, textAlign: 'center', flexShrink: 0 }}>
                      {i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}º`}
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {garcons[r.id] ?? 'Garçom'}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                        ✍️ {r.lancou} · 🍽️ {r.entregou} · 🧾 {r.fechou}
                        {temBolo && (ehDaEquipe(r.id)
                          ? <> · <span style={{ color: 'var(--success)', fontWeight: 700 }}>{fmt(ganhoDe(r))}</span></>
                          : <> · <span style={{ fontWeight: 700 }}>não divide (loja)</span></>
                        )}
                      </div>
                    </div>
                    <div style={{ textAlign: 'right', flexShrink: 0 }}>
                      <div style={{ fontSize: 20, fontWeight: 900, lineHeight: 1 }}>{r.pontos}</div>
                      <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>pontos</div>
                    </div>
                  </div>
                ))}

                {temBolo ? (
                  <div style={{ paddingTop: 10, marginTop: 4, borderTop: '1px dashed var(--border)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontWeight: 800, fontSize: 13.5 }}>
                      <span>Bolo do dia ({rateioPct}% de {fmt(taxaDoDia)} de taxa)</span>
                      <span style={{ color: 'var(--success)', whiteSpace: 'nowrap' }}>{fmt(bolo)}</span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>
                      {pontosDaLoja} pontos da equipe · cada ponto vale {fmt(valorPorPonto)}
                      {' '}(ponto de ADM não conta aqui)
                    </div>
                  </div>
                ) : Number(rateioPct) > 0 && (
                  <div style={{ paddingTop: 10, marginTop: 4, borderTop: '1px dashed var(--border)', fontSize: 12, color: 'var(--text-muted)' }}>
                    Ainda não há taxa arrecadada hoje — o bolo aparece quando a primeira conta fechar.
                  </div>
                )}
              </details>
            )}

            {/* ── A receber: acumula até o dono pagar (mig 0230) ──
                O ranking de cima é do DIA e zera de madrugada. Este não zera:
                soma dia a dia desde o último acerto de cada um, porque o dono
                não paga toda noite. */}
            {acumulado.length > 0 && (
              <details className="card hist-dobravel" data-sec="receber" onToggle={lembrarSecao} open={secoes.receber}>
                <summary className="hist-sec">
                  <span className="hist-sec-titulo">💰 A receber (acumulado)</span>
                  <span className="hist-sec-resumo">{fmt(acumulado.reduce((s2, a) => s2 + Number(a.valor || 0), 0))}</span>
                </summary>
                <p style={{ fontSize: 11.5, color: 'var(--text-muted)', margin: '0 0 12px', lineHeight: 1.45 }}>
                  Vai somando todo dia e só zera quando você paga. Cada dia entra com o bolo daquele
                  dia — dia parado rende pouco, dia cheio rende mais.
                </p>
                {acumulado.map(a => (
                  <Fragment key={a.garcom_id}>
                    <div style={{
                      display: 'flex', alignItems: 'center', gap: 10, padding: '11px 0',
                      borderTop: '1px solid var(--border)',
                    }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 700, fontSize: 14 }}>{a.nome}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                          {a.pontos} pontos · {a.dias} dia(s) · desde {dataCurta(a.desde)}
                        </div>
                        {/* Um número só é o que o garçom tem que aceitar de olhos
                            fechados. Aqui ele abre e confere dia por dia — é o
                            que a semana de pagamento pede. */}
                        <button type="button" onClick={() => abrirExtrato(a.garcom_id)}
                          style={{
                            marginTop: 6, padding: 0, border: 'none', background: 'none', cursor: 'pointer',
                            color: 'var(--primary)', fontSize: 12, fontWeight: 700,
                          }}>
                          {extratoAberto === a.garcom_id ? '▲ esconder o dia a dia' : '▼ ver dia a dia'}
                        </button>
                      </div>
                      <div style={{ fontSize: 18, fontWeight: 900, color: 'var(--success)', whiteSpace: 'nowrap' }}>
                        {fmt(a.valor)}
                      </div>
                      {ehAdmin && (
                        <button type="button" disabled={pagando === a.garcom_id || Number(a.valor) <= 0}
                          onClick={() => pagarGarcom(a)}
                          style={{
                            flexShrink: 0, padding: '8px 12px', borderRadius: 9, fontWeight: 800, fontSize: 12.5,
                            cursor: Number(a.valor) > 0 ? 'pointer' : 'default',
                            opacity: Number(a.valor) > 0 ? 1 : .4,
                            border: '1.5px solid var(--success)', background: 'transparent', color: 'var(--success)',
                          }}>
                          {pagando === a.garcom_id ? '...' : '✅ Paguei'}
                        </button>
                      )}
                    </div>

                    {extratoAberto === a.garcom_id && (
                      <div style={{
                        margin: '0 0 10px', padding: '10px 12px', borderRadius: 10,
                        background: 'var(--surface-hover)', border: '1px solid var(--border)',
                      }}>
                        {extrato === 'carregando' ? (
                          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Somando os dias…</div>
                        ) : !extrato?.length ? (
                          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Nenhum dia ainda neste período.</div>
                        ) : (
                          <>
                            {extrato.map(d => (
                              <div key={d.dia} style={{
                                display: 'flex', alignItems: 'baseline', justifyContent: 'space-between',
                                gap: 8, padding: '7px 0', borderTop: '1px dashed var(--border)',
                              }}>
                                <div style={{ minWidth: 0 }}>
                                  <div style={{ fontSize: 13, fontWeight: 700 }}>{diaDaSemana(d.dia)}</div>
                                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                    {d.pontos} de {Number(d.pts_equipe)} pontos da equipe · bolo {fmt(d.bolo_dia)}
                                  </div>
                                </div>
                                <strong style={{ fontSize: 14.5, color: 'var(--success)', whiteSpace: 'nowrap' }}>
                                  {fmt(d.valor)}
                                </strong>
                              </div>
                            ))}
                            <div style={{
                              display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 8, paddingTop: 8,
                              borderTop: '1px solid var(--border)', fontSize: 13, fontWeight: 800,
                            }}>
                              <span>Soma dos {extrato.length} dia(s)</span>
                              <span>{fmt(extrato.reduce((s, d) => s + Number(d.valor || 0), 0))}</span>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </Fragment>
                ))}
                {ehAdmin && (
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 10, lineHeight: 1.45 }}>
                    O "Paguei" só marca aqui que você acertou com ele — não mexe no caixa. A partir do
                    dia seguinte a conta dele recomeça do zero.
                  </div>
                )}
              </details>
            )}

            {/* ── Dono: o que JÁ foi pago pra equipe ──
                O "A receber" mostra a dívida; este mostra o que saiu. Agrupado
                por garçom porque a pergunta do dono é "quanto já paguei pro
                Romário", não "o que aconteceu no dia 16". */}
            {ehAdmin && acertosPagos.length > 0 && (
              <details className="card hist-dobravel" data-sec="pagos" onToggle={lembrarSecao} open={secoes.pagos}>
                <summary className="hist-sec">
                  <span className="hist-sec-titulo">✅ Já pago pra equipe</span>
                  <span className="hist-sec-resumo">{fmt(acertosPagos.reduce((s2, a) => s2 + Number(a.valor || 0), 0))}</span>
                </summary>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 10 }}>
                  Cada "Paguei" que você marcou. Toque no nome pra ver as datas.
                </div>
                {Object.entries(acertosPagos.reduce((m, a) => {
                  (m[a.garcom_id] ??= []).push(a); return m
                }, {})).map(([gid, lista]) => {
                  const total = lista.reduce((s2, a) => s2 + Number(a.valor || 0), 0)
                  const aberto = pagosAberto === gid
                  return (
                    <Fragment key={gid}>
                      <button type="button" onClick={() => setPagosAberto(aberto ? null : gid)}
                        style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
                          gap: 8, padding: '9px 0', borderTop: '1px solid var(--border)', background: 'none',
                          border: 'none', borderTopStyle: 'solid', cursor: 'pointer', color: 'var(--text)', textAlign: 'left' }}>
                        <span>
                          <span style={{ fontWeight: 700, fontSize: 13.5 }}>{garcons[gid] ?? 'Garçom'}</span>
                          <span style={{ display: 'block', fontSize: 11.5, color: 'var(--text-muted)' }}>
                            {lista.length} acerto(s) · último em {dataCurta(String(lista[0]?.pago_em ?? '').slice(0, 10))}
                          </span>
                        </span>
                        <span style={{ fontWeight: 900, color: 'var(--success)', whiteSpace: 'nowrap' }}>{fmt(total)}</span>
                      </button>
                      {aberto && (
                        <div style={{ padding: '4px 0 10px 10px' }}>
                          {lista.map(a => (
                            <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12.5, padding: '4px 0' }}>
                              <span style={{ color: 'var(--text-muted)' }}>
                                até {dataCurta(a.ate_dia)} · {a.pontos} pontos · pago em {dataCurta(String(a.pago_em ?? '').slice(0, 10))}
                              </span>
                              <strong>{fmt(a.valor)}</strong>
                            </div>
                          ))}
                        </div>
                      )}
                    </Fragment>
                  )
                })}
              </details>
            )}

            {/* ── Garçom: histórico de comissões já recebidas ── */}
            {!ehAdmin && acertosRecebidos.length > 0 && (
              <div className="card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, marginBottom: 12 }}>
                  <span style={{ fontSize: 14, fontWeight: 800 }}>✅ Comissões já recebidas</span>
                  <span style={{ fontSize: 13, fontWeight: 900, color: 'var(--success)' }}>
                    {fmt(acertosRecebidos.reduce((s2, a) => s2 + Number(a.valor || 0), 0))} no total
                  </span>
                </div>
                {acertosRecebidos.map(a => (
                  <div key={a.id} style={{
                    display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
                    gap: 8, padding: '9px 0', borderTop: '1px solid var(--border)',
                    fontSize: 13,
                  }}>
                    <div>
                      {/* Duas datas dizem coisas diferentes: até quando o acerto
                          cobre, e o dia em que o dinheiro foi para a mão dele. */}
                      <div style={{ fontWeight: 700 }}>Até {dataCurta(a.ate_dia)}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {a.pontos} pontos{a.pago_em ? ` · pago em ${dataCurta(String(a.pago_em).slice(0, 10))}` : ''}
                      </div>
                    </div>
                    <div style={{ fontWeight: 900, color: 'var(--success)', whiteSpace: 'nowrap' }}>{fmt(a.valor)}</div>
                  </div>
                ))}
              </div>
            )}

            {/* ── Dono: quanto vale cada gesto ── */}
            {ehAdmin && (
              <details className="card hist-dobravel" data-sec="gestos" onToggle={lembrarSecao} open={secoes.gestos}>
                <summary className="hist-sec">
                  <span className="hist-sec-titulo">⚙️ Quanto vale cada gesto</span>
                  <span className="hist-sec-resumo">{''}</span>
                </summary>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {[['lancar', '✍️ Lançar item'], ['entregar', '🍽️ Entregar item'], ['fechar', '🧾 Fechar conta']].map(([k, lbl]) => (
                    <label key={k} style={{
                      flex: '1 1 140px', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                      gap: 8, padding: '9px 11px', borderRadius: 10,
                      background: 'var(--surface-hover)', border: '1px solid var(--border)',
                      fontSize: 12.5, color: 'var(--text-muted)',
                    }}>
                      <span style={{ whiteSpace: 'nowrap' }}>{lbl}</span>
                      <input type="number" min="0" max="99" step="1" value={pontosCfg[k]}
                        onChange={e => setPontosCfg(p => ({ ...p, [k]: e.target.value }))}
                        onBlur={e => salvarPontos(k, e.target.value)}
                        style={{ width: 48, padding: '5px 6px', borderRadius: 7, textAlign: 'center', fontWeight: 800,
                          border: '1px solid var(--border)', background: 'var(--input-bg, var(--bg))', color: 'var(--text)' }} />
                    </label>
                  ))}
                </div>
                <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginTop: 12, fontSize: 12.5, color: 'var(--text-muted)' }}>
                  Quanto da <strong style={{ color: 'var(--text)' }}>taxa de serviço</strong> vai pros garçons (0 = não usa)
                  <input type="number" min="0" max="100" step="1" value={rateioPct}
                    onChange={e => setRateioPct(e.target.value)} onBlur={e => salvarRateio(e.target.value)}
                    style={{ width: 64, padding: '5px 8px', borderRadius: 8, textAlign: 'center', fontWeight: 800, flexShrink: 0,
                      border: '1px solid var(--border)', background: 'var(--input-bg, var(--bg))', color: 'var(--text)' }} />
                </label>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 6, lineHeight: 1.5 }}>
                  É uma fatia do que a loja JÁ arrecadou de taxa — o bolo nunca estoura. Se a equipe
                  trabalhar mais, o ponto vale menos e a loja paga o mesmo; em dia fraco, paga menos.
                  {Number(rateioPct) > 0 && (
                    <> Hoje a loja arrecadou {fmt(taxaDoDia)} de taxa, então {rateioPct}% dá
                    <strong style={{ color: 'var(--success)' }}> {fmt(bolo)}</strong> pra dividir.</>
                  )}
                </div>
              </details>
            )}
          </div>
        )
      })()}

      {/* Filtro por data */}
      <div className="card" style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <label style={{ fontSize: 13, fontWeight: 700 }} htmlFor="hist-dia">📅 Dia</label>
        <input id="hist-dia" type="date" value={dia} max={new Date().toLocaleDateString('en-CA')}
          onChange={e => setDia(e.target.value)}
          style={{ padding: '7px 10px', borderRadius: 8, border: '1.5px solid var(--border)',
            background: 'var(--surface)', color: 'var(--text)', fontSize: 14, fontWeight: 600 }} />
        {dia && (
          <button type="button" onClick={() => setDia('')}
            style={{ padding: '7px 12px', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 700,
              border: '1.5px solid var(--border)', background: 'transparent', color: 'var(--text)' }}>
            Voltar às últimas
          </button>
        )}
        <label style={{ fontSize: 13, fontWeight: 700, marginLeft: 6 }} htmlFor="hist-forma">💳 Pagamento</label>
        <select id="hist-forma" value={formaFiltro} onChange={e => setFormaFiltro(e.target.value)}
          style={{ padding: '7px 10px', borderRadius: 8, border: '1.5px solid var(--border)',
            background: 'var(--surface)', color: 'var(--text)', fontSize: 14, fontWeight: 600 }}>
          <option value="">Todas</option>
          {formasNaLista.map(([id, lbl]) => <option key={id} value={id}>{lbl}</option>)}
          {formaFiltro && !formasNaLista.some(([id]) => id === formaFiltro) && <option value={formaFiltro}>{FORMA_LABEL[formaFiltro] ?? formaFiltro}</option>}
        </select>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          {carregandoDia ? 'buscando...' : dia ? `contas fechadas em ${rotuloDia}` : 'mostrando as últimas 100 contas'}
        </span>
      </div>

      {comandasFiltradas.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 32 }}>
          {formaFiltro ? 'Nenhuma conta com essa forma de pagamento.' : dia ? 'Nenhuma conta fechada nesse dia.' : ehAdmin ? 'Nenhuma conta fechada ainda. Feche uma conta no Salão que ela aparece aqui. 🧾' : 'Você ainda não teve mesa fechada. Assim que fechar, ela aparece aqui. 🧾'}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {comandasFiltradas.map(c => {
            const expandida = aberta === c.id
            return (
              <div key={c.id} className="card" style={{ padding: 0, overflow: 'hidden' }}>
                <button type="button" onClick={() => setAberta(expandida ? null : c.id)}
                  style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 12, padding: '14px 16px', background: 'transparent', border: 'none', cursor: 'pointer', textAlign: 'left', color: 'var(--text)' }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 700, fontSize: 15 }}>
                      {c.numero_mesa ? rotuloComanda(c) : 'Balcão'}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                      {horaBR(c.fechada_at)} · {FORMA_LABEL[c.forma_pagamento] ?? c.forma_pagamento ?? '—'}
                      {cobrancasOnlinePagas(c).length > 0 && (
                        <span title="Recebido pelo QR do Mercado Pago"
                          style={{ marginLeft: 5, padding: '1px 6px', borderRadius: 20, fontSize: 10,
                            fontWeight: 800, background: 'rgba(34,197,94,.16)', color: '#22c55e',
                            border: '1px solid rgba(34,197,94,.45)' }}>
                          online
                        </span>
                      )}
                      {' · '}{(c.comanda_itens ?? []).length} {(c.comanda_itens ?? []).length === 1 ? 'item' : 'itens'}
                    </div>
                    {/* Quanto ele ganhou nesta mesa. É a pergunta que o garçom
                        faz olhando o histórico — o total do dia não responde
                        "e nessa mesa aqui, quanto eu tirei?". */}
                    {pontosNaConta(c) > 0 && (
                      <div style={{ fontSize: 12.5, color: 'var(--primary)', fontWeight: 700, marginTop: 1 }}>
                        ✨ {ehAdmin ? 'pontos nesta mesa' : 'seus pontos aqui'}: {pontosNaConta(c)}
                      </div>
                    )}
                    {(c.garcom_id || c.fechada_por) && (
                      <div style={{ fontSize: 12, color: 'var(--primary)', fontWeight: 600 }}>
                        {c.garcom_id && garcons[c.garcom_id] && <>👤 abriu: {garcons[c.garcom_id]}</>}
                        {c.garcom_id && garcons[c.garcom_id] && c.fechada_por && garcons[c.fechada_por] && ' · '}
                        {c.fechada_por && garcons[c.fechada_por] && <>🧾 fechou: {garcons[c.fechada_por]}</>}
                      </div>
                    )}
                    {c.cliente && (
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', fontWeight: 600 }}>
                        🧑 Cliente: {c.cliente.nome}{c.cliente.telefone ? ` · ${c.cliente.telefone}` : ''}
                      </div>
                    )}
                  </div>
                  <strong style={{ fontSize: 16 }}>{fmt(c.total)}</strong>
                  <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{expandida ? '▲' : '▼'}</span>
                </button>

                {expandida && (
                  <div style={{ padding: '0 16px 14px', borderTop: '1px solid var(--border)' }}>
                    {(c.comanda_itens ?? []).map(it => (
                      <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                        <div>
                          <div style={{ fontSize: 13.5 }}>{it.quantidade}× {it.nome}</div>
                          {it.observacao && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>📝 {it.observacao}</div>}
                          {/* A trilha de quem fez o quê. Estava só no banco: quando o
                              cliente contestava um item na hora de pagar, a resposta
                              existia mas ninguém conseguia olhar. Agora está na linha
                              do próprio item — que é onde a pergunta nasce. */}
                          {(it.lancado_por || it.entregue_por) && (
                            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                              {it.lancado_por && <>✍️ lançou: {garcons[it.lancado_por] ?? '—'}</>}
                              {it.lancado_por && it.entregue_por && ' · '}
                              {it.entregue_por && <>🍽️ entregou: {garcons[it.entregue_por] ?? '—'}</>}
                            </div>
                          )}
                        </div>
                        <span style={{ fontSize: 13, fontWeight: 600 }}>{fmt(it.preco_unitario * it.quantidade)}</span>
                      </div>
                    ))}
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, paddingTop: 8, color: 'var(--text-muted)' }}>
                      <span>Subtotal</span><span>{fmt(c.subtotal)}</span>
                    </div>
                    {Number(c.taxa_servico) > 0 && (
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: 'var(--text-muted)' }}>
                        <span>Taxa de serviço</span><span>{fmt(c.taxa_servico)}</span>
                      </div>
                    )}
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 15, fontWeight: 800, paddingTop: 6 }}>
                      <span>Total</span><span>{fmt(c.total)}</span>
                    </div>

                    {/* Forma de pagamento — mostra e deixa corrigir se lançou errado */}
                    <div style={{ marginTop: 12, padding: '10px 12px', borderRadius: 10, border: '1px solid var(--border)', background: 'var(--surface-hover)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ fontSize: 13.5 }}>
                          💳 Pagamento: <strong>{formaComOrigem(c)}</strong>
                        </span>
                        {/* Vendedor também troca: é quem cuida do caixa (Braseiro Trailer, 27/10/2026). */}
                        {(ehAdmin || profile?.perfil === 'vendedor') && editandoForma !== c.id && cobrancasOnlinePagas(c).length === 0 && (
                          <button type="button" onClick={() => setEditandoForma(c.id)}
                            style={{ padding: '5px 12px', borderRadius: 8, cursor: 'pointer', border: '1px solid var(--border)',
                              background: 'transparent', color: 'var(--primary)', fontSize: 12.5, fontWeight: 700 }}>
                            Trocar
                          </button>
                        )}
                      </div>

                      {/* O número do pagamento no Mercado Pago. É por ele que a
                          loja acha essa venda no extrato do MP quando o valor
                          bate em duas contas do mesmo dia — e é o que prova de
                          onde veio o dinheiro. Trocar a forma some quando é
                          online: não é lançamento à mão, tem comprovante. */}
                      {cobrancasOnlinePagas(c).map(cb => (
                        <div key={cb.id} style={{ marginTop: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
                          🟢 Recebido no Mercado Pago · {fmt(cb.valor)} · pagamento <code>{cb.mp_payment_id}</code>
                        </div>
                      ))}

                      {editandoForma === c.id && (
                        <div style={{ marginTop: 10 }}>
                          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>Escolha a forma correta:</div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {[...FORMAS_EDIT.slice(0, -1), ...valesAtivos(empresa).map(v => [v.value, v.label]), FORMAS_EDIT[FORMAS_EDIT.length - 1]].map(([id, lbl]) => (
                              <button key={id} type="button" disabled={salvandoForma} onClick={() => trocarForma(c, id)}
                                style={{ padding: '7px 12px', borderRadius: 8, cursor: salvandoForma ? 'wait' : 'pointer', fontWeight: 700, fontSize: 13,
                                  border: `1.5px solid ${c.forma_pagamento === id ? 'var(--primary)' : 'var(--border)'}`,
                                  background: c.forma_pagamento === id ? 'rgba(124,58,237,.1)' : 'transparent', color: 'var(--text)' }}>
                                {lbl}
                              </button>
                            ))}
                            <button type="button" onClick={() => setEditandoForma(null)}
                              style={{ padding: '7px 12px', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 13,
                                border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-muted)' }}>
                              Cancelar
                            </button>
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 8 }}>
                            Fiado precisa de um cliente ligado à conta (é dívida, não entra no caixa).
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Segunda via: NÃO é só do dono. Quem fica sem o papel é
                        quem fechou a conta — em geral o garçom, com a térmica
                        dele caindo do Bluetooth na hora errada. */}
                    <button type="button" onClick={() => imprimirSegundaVia(c)} disabled={imprimindo === c.id}
                      style={{ width: '100%', marginTop: 12, padding: '10px 0', borderRadius: 10,
                        cursor: imprimindo === c.id ? 'wait' : 'pointer',
                        border: '1px solid var(--border)', background: 'transparent',
                        color: 'var(--text)', fontSize: 13.5, fontWeight: 700 }}>
                      {imprimindo === c.id ? 'Enviando…' : '🖨️ Imprimir segunda via'}
                    </button>
                    <button type="button" onClick={() => setReciboDe({ comanda: c, nome: c.cliente?.nome || '' })} disabled={imprimindo === c.id}
                      style={{ width: '100%', marginTop: 8, padding: '10px 0', borderRadius: 10, cursor: 'pointer',
                        border: '1px solid var(--border)', background: 'transparent',
                        color: 'var(--text)', fontSize: 13.5, fontWeight: 700 }}>
                      🧾 Imprimir recibo
                    </button>
                    {impMsg?.id === c.id && (
                      <div style={{ fontSize: 12.5, color: 'var(--text-muted)', textAlign: 'center', marginTop: 6 }}>{impMsg.texto}</div>
                    )}

                    {/* NOTA FISCAL DA VENDA DE SALAO (24/10/2026)
                        O botao de emitir so existia no delivery, e no Agv a mesa
                        e a maior parte do movimento: a loja gerava nota de uma
                        parte do dia so. O bloco e o MESMO do delivery (componente
                        compartilhado), pra nao existirem duas regras fiscais que
                        amanha discordam. */}
                    <NotaFiscalVenda
                      empresaId={empresa?.id}
                      venda={{
                        tipo: 'comanda',
                        id: c.id,
                        itens: c.comanda_itens ?? [],
                        forma_pagamento: c.forma_pagamento,
                        status: c.status,
                      }}
                    />
                    {impMsg?.id === c.id && impMsg.conectar && (
                      <button type="button" onClick={() => conectarEImprimir(c)} disabled={imprimindo === c.id}
                        style={{ width: '100%', marginTop: 8, padding: '10px 0', borderRadius: 10, cursor: 'pointer',
                          border: '1.5px solid var(--primary)', background: 'rgba(124,58,237,.08)',
                          color: 'var(--primary)', fontSize: 13.5, fontWeight: 800 }}>
                        {imprimindo === c.id ? 'Conectando…' : '🔌 Conectar a impressora e imprimir'}
                      </button>
                    )}

                    {/* Ligar/trocar o cliente deste pedido já fechado — mexe em fiado
                        e no cadastro, então é coisa de dono. */}
                    {ehAdmin && (
                    <button type="button" onClick={() => setPickerComanda(c)}
                      style={{ width: '100%', marginTop: 12, padding: '10px 0', borderRadius: 10, cursor: 'pointer',
                        border: `1.5px ${c.cliente ? 'solid var(--border)' : 'dashed var(--primary)'}`,
                        background: c.cliente ? 'transparent' : 'rgba(124,58,237,.06)',
                        color: c.cliente ? 'var(--text)' : 'var(--primary)', fontSize: 13.5, fontWeight: 700 }}>
                      {c.cliente ? `🧑 ${c.cliente.nome} · trocar cliente` : '➕ Ligar cliente a este pedido'}
                    </button>
                    )}

                    {/* Lançou errado e só viu depois de fechar, ou o cliente
                        voltou pra devolver (mig 0426). Coisa de dono: mexe no
                        caixa e no estoque. */}
                    {ehAdmin && (
                      <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                        <button type="button" onClick={() => setEditandoConta(c)}
                          style={{ flex: 1, padding: '10px 0', borderRadius: 10, cursor: 'pointer',
                            border: '1px solid var(--border)', background: 'transparent',
                            color: 'var(--text)', fontSize: 13.5, fontWeight: 700 }}>
                          ✏️ Editar itens
                        </button>
                        <button type="button" onClick={() => cancelarConta(c)} disabled={cancelandoConta === c.id}
                          style={{ flex: 1, padding: '10px 0', borderRadius: 10,
                            cursor: cancelandoConta === c.id ? 'wait' : 'pointer',
                            border: '1px solid rgba(239,68,68,.5)', background: 'transparent',
                            color: 'var(--danger, #ef4444)', fontSize: 13.5, fontWeight: 700 }}>
                          {cancelandoConta === c.id ? 'Cancelando…' : '🚫 Cancelar a conta'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* A lista inteira virou tela própria (12/10/2026): aqui no fim ela ficava
          escondida atrás de toda a rolagem. Fica só o atalho. */}
      {eventos.length > 0 && (
        <Link to="/presencial/desfeitos" className="card"
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            gap: 10, marginBottom: 12, textDecoration: 'none', color: 'var(--text)' }}>
          <span style={{ fontSize: 13.5, fontWeight: 700 }}>
            ↩️ {ehAdmin ? 'Cancelamentos e itens removidos' : 'O que você desfez'}
          </span>
          <span style={{ fontSize: 12.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
            {eventos.length} · ver →
          </span>
        </Link>
      )}

      {reciboDe && (
        <div onClick={() => setReciboDe(null)}
          style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <form onClick={e => e.stopPropagation()}
            onSubmit={e => { e.preventDefault(); gerarRecibo(reciboDe.comanda, reciboDe.nome.trim()) }}
            onKeyDown={e => { if (e.key === 'Escape') setReciboDe(null) }}
            style={{ width: '100%', maxWidth: 380, background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 16, padding: 22, boxShadow: '0 20px 60px rgba(0,0,0,.45)' }}>
            <div style={{ fontSize: 34, textAlign: 'center' }}>🧾</div>
            <div style={{ fontSize: 18, fontWeight: 800, textAlign: 'center', marginTop: 4 }}>Imprimir recibo</div>
            <div style={{ fontSize: 26, fontWeight: 800, textAlign: 'center', color: 'var(--primary)', margin: '6px 0 16px' }}>
              {fmt(reciboDe.comanda.total)}
            </div>
            <label htmlFor="recibo-nome" style={{ fontSize: 13, fontWeight: 700, display: 'block', marginBottom: 6 }}>
              Em nome de quem? <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}>(pode deixar em branco)</span>
            </label>
            <input id="recibo-nome" autoFocus autoComplete="off" placeholder="Nome do cliente ou da empresa"
              value={reciboDe.nome} onChange={e => setReciboDe(r => ({ ...r, nome: e.target.value }))}
              style={{ width: '100%', boxSizing: 'border-box', padding: '12px 14px', fontSize: 15, borderRadius: 10, border: '1.5px solid var(--border)', background: 'var(--surface-hover)', color: 'var(--text)' }} />
            <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
              <button type="button" onClick={() => setReciboDe(null)}
                style={{ flex: 1, padding: '12px 0', borderRadius: 10, cursor: 'pointer', fontWeight: 700, fontSize: 14, border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-muted)' }}>
                Cancelar
              </button>
              <button type="submit"
                style={{ flex: 2, padding: '12px 0', borderRadius: 10, cursor: 'pointer', fontWeight: 800, fontSize: 14, border: 'none', background: 'var(--primary)', color: '#fff' }}>
                🖨️ Imprimir
              </button>
            </div>
          </form>
        </div>
      )}

      {pickerComanda && (
        <ClientePicker
          empresaId={empresaId}
          titulo={fiadoPendente === pickerComanda.id
            ? 'Quem vai ficar devendo?'
            : pickerComanda.numero_mesa ? `Cliente da ${rotuloComanda(pickerComanda, { comNome: false })}` : 'Cliente do pedido'}
          /* Virando fiado, "tirar o cliente" não faz sentido: sem dono não há
             dívida. Nos outros casos continua liberado. */
          permitirTirar={!!pickerComanda.cliente && fiadoPendente !== pickerComanda.id}
          onPick={(cli) => ligarCliente(pickerComanda, cli)}
          onFechar={() => { setPickerComanda(null); setFiadoPendente(null) }}
        />
      )}

      {editandoConta && (
        <EditarContaFechada
          comanda={editandoConta}
          empresa={empresa}
          onFechar={() => setEditandoConta(null)}
          onSalvo={(r) => {
            const id = editandoConta.id
            setEditandoConta(null)
            recarregarConta(id)
            const dif = Number(r?.diferenca || 0)
            if (Math.abs(dif) >= 0.005 && r?.forma !== 'fiado') {
              window.alert(dif > 0
                ? `Conta salva. Entrou mais ${fmt(dif)} no caixa de hoje.`
                : `Conta salva. ${fmt(-dif)} saiu do caixa de hoje como devolução.`)
            }
          }}
        />
      )}
    </div>
  )
}
