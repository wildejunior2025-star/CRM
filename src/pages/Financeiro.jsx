import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { supabase, fetchAll } from '../lib/supabaseClient'
import { calcIfoodLiquido, FORMA_ENTREGA_LABEL } from '../lib/ifoodLiquido'
import IfoodIcon from '../components/IfoodIcon'
import DespesasLucro from './DespesasLucro'
import ClientesFiado from './ClientesFiado'
import ConciliacaoIfood from '../components/ConciliacaoIfood'
import { useAuth } from '../hooks/useAuth'
import '../components/Page.css'
import './Financeiro.css'

const fmtBRL = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const pad = n => String(n).padStart(2, '0')
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const ddmm = d => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`
const parseValor = s => {
  let x = String(s ?? '').trim().replace(/[^\d.,]/g, '')
  if (!x) return 0
  if (x.includes(',')) x = x.replace(/\./g, '').replace(',', '.')
  return Number(x) || 0
}

// Ciclo iFood: apuração seg–dom; deposita na QUARTA seguinte (domingo + 3).
function inicioSemana(d = new Date()) {
  const x = new Date(d); x.setHours(0, 0, 0, 0)
  const dow = x.getDay()
  x.setDate(x.getDate() - (dow === 0 ? 6 : dow - 1))
  return x
}
const addDias = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x }

// Período de apuração do iFood: semana seg–dom, mas cortada no início do mês
// (o iFood reseta o período dia 1). Ex: 01–05/07 (parcial), 06–12, 13–19.
function periodoIfood(d = new Date()) {
  const seg = inicioSemana(d)
  const dom = addDias(seg, 6)
  const mesIni = new Date(d.getFullYear(), d.getMonth(), 1); mesIni.setHours(0, 0, 0, 0)
  const mesFim = new Date(d.getFullYear(), d.getMonth() + 1, 0); mesFim.setHours(0, 0, 0, 0)
  return { ini: seg < mesIni ? mesIni : seg, fim: dom > mesFim ? mesFim : dom, seg }
}

const PERIODOS = [['hoje', 'Hoje'], ['7d', '7 dias'], ['30d', '30 dias'], ['mes', 'Mês'], ['custom', 'Personalizado']]

function rangeFin(periodo, custIni, custFim) {
  const now = new Date()
  const inicioDia = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
  if (periodo === '7d')  { const s = inicioDia(now); s.setDate(s.getDate() - 7);  return { start: s.toISOString(), end: null } }
  if (periodo === '30d') { const s = inicioDia(now); s.setDate(s.getDate() - 30); return { start: s.toISOString(), end: null } }
  if (periodo === 'mes') { return { start: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(), end: null } }
  if (periodo === 'custom') {
    const s = new Date(custIni + 'T00:00:00')
    const e = new Date((custFim || custIni) + 'T00:00:00'); e.setDate(e.getDate() + 1)
    return { start: s.toISOString(), end: e.toISOString() }
  }
  return { start: inicioDia(now).toISOString(), end: null }
}

const NUM_SEMANAS = 5

export default function Financeiro() {
  const { profile } = useAuth()
  const empresaId = profile?.empresa_id

  // A aba mora na URL (?aba=lucro): F5 e o botão voltar ficam na tela certa, e cada aba tem link próprio.
  // Sem ?aba= na URL, cai na última que a pessoa usou (localStorage) — o comportamento de antes.
  const [params, setParams] = useSearchParams()
  const ABAS = ['recebimentos', 'lucro', 'fiado', 'ifood']
  const doParam = params.get('aba')
  const aba = ABAS.includes(doParam) ? doParam
    : (() => { try { const a = localStorage.getItem('fin_aba'); return ABAS.includes(a) ? a : 'recebimentos' } catch { return 'recebimentos' } })()
  const trocarAba = (id) => {
    try { localStorage.setItem('fin_aba', id) } catch { /* ignora */ }
    setParams({ aba: id })            // troca de aba zera a sub-aba (cada aba abre na sua primeira)
  }
  const [periodoD, setPeriodoD] = useState('mes')
  const [custIni, setCustIni]   = useState(ymd(new Date()))
  const [custFim, setCustFim]   = useState(ymd(new Date()))
  const [pedidos, setPedidos]   = useState([])
  const [loadingD, setLoadingD] = useState(true)
  const [cashbackPeriodo, setCashbackPeriodo] = useState(0)

  // ── iFood: semanas (a receber na quarta) + anúncio por semana ──
  const [semanas, setSemanas] = useState([])     // [{iniYMD, inicio, fim, pagamento, situacao, liq, nped}]
  const [mesFiltro, setMesFiltro] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}` })  // padrão = mês atual; '' = recentes. Filtra SÓ as "semanas anteriores"
  const [semanasMes, setSemanasMes] = useState(null)  // semanas do mês filtrado (null = sem filtro)
  const [ads, setAds]         = useState({})      // { [periodo_ini]: valor } (anúncio digitado)
  const [repImp, setRepImp]   = useState({})      // { [periodo_ini]: {valor_repasse, situacao, ...} } (PDF importado)
  // Quem antecipa recebe antes e paga taxa: o que CAI na conta é menor que o
  // repasse apurado. { [periodo_ini]: { taxa, liquido, pagamento } }
  const [antec, setAntec]     = useState({})
  const [abertoAtual, setAbertoAtual] = useState(false)
  const [entregaPropria, setEntregaPropria] = useState(true)  // no iFood: motoboy da loja x entrega parceira
  const [abertoAnt, setAbertoAnt] = useState({})   // { [iniYMD]: bool } semanas anteriores expandidas
  const [abertoCanal, setAbertoCanal] = useState({})   // { [canal]: bool } cards de canal próprio expandidos
  const [entExp, setEntExp]   = useState(false)
  const [importing, setImporting] = useState(false)
  const [importMsg, setImportMsg] = useState(null)
  const fileRef = useRef(null)

  // ── iFood: repasse automático pela API Financial (mig 0260) ──
  // { status: 'ok'|'sem_permissao'|'erro'|null, syncEm, erro } — null = loja sem iFood
  const [syncIfood, setSyncIfood] = useState(null)
  const [sincronizando, setSincronizando] = useState(false)

  // Uma empresa pode ter mais de uma loja no iFood. O status que aparece é o
  // "melhor que dá pra afirmar": se alguma sincronizou, está sincronizando; se
  // nenhuma e alguma deu erro, é erro; senão é o iFood que ainda não liberou.
  async function loadSyncIfood() {
    if (!empresaId) return
    const { data } = await supabase.from('ifood_config')
      .select('financeiro_status, financeiro_sync_em, financeiro_erro')
      .eq('empresa_id', empresaId).not('merchant_id', 'is', null)
    const linhas = data ?? []
    if (!linhas.length) { setSyncIfood(null); return }
    const ok = linhas.filter(l => l.financeiro_status === 'ok')
    const erro = linhas.find(l => l.financeiro_status === 'erro')
    const ultima = (arr) => arr.map(l => l.financeiro_sync_em).filter(Boolean).sort().pop() ?? null
    if (ok.length) setSyncIfood({ status: 'ok', syncEm: ultima(ok), erro: null })
    else if (erro) setSyncIfood({ status: 'erro', syncEm: erro.financeiro_sync_em, erro: erro.financeiro_erro })
    else if (linhas.some(l => l.financeiro_status === 'sem_permissao')) setSyncIfood({ status: 'sem_permissao', syncEm: ultima(linhas), erro: null })
    else setSyncIfood({ status: null, syncEm: null, erro: null })
  }
  useEffect(() => { loadSyncIfood() }, [empresaId])

  async function atualizarRepasseIfood() {
    if (!empresaId || sincronizando) return
    setSincronizando(true)
    setImportMsg(null)
    try {
      const { data, error } = await supabase.functions.invoke('ifood-integration', {
        body: { acao: 'financeiro_sync', empresa_id: empresaId },
      })
      if (error) throw new Error(error.message)
      if (data?.ok === false) throw new Error(data.error || 'o iFood não respondeu')
      const r = data?.resultados ?? []
      if (r.some(x => x.status === 'ok')) {
        const n = r.reduce((s, x) => s + (x.lancamentos || 0), 0)
        setImportMsg({ tipo: 'ok', txt: `Repasse atualizado com o iFood — ${n} lançamento${n === 1 ? '' : 's'} conferido${n === 1 ? '' : 's'}.` })
      } else if (r.some(x => x.status === 'erro')) {
        setImportMsg({ tipo: 'erro', txt: 'O iFood não respondeu agora. Tente de novo em alguns minutos.' })
      } else {
        setImportMsg({ tipo: 'erro', txt: 'O iFood ainda não liberou o repasse automático pra sua loja. Enquanto isso, importe o PDF do repasse.' })
      }
    } catch (err) {
      setImportMsg({ tipo: 'erro', txt: `Não consegui falar com o iFood: ${err.message || err}` })
    }
    await loadSyncIfood()
    await loadSemanas()
    if (mesFiltro) await loadSemanasMes(mesFiltro)
    setSincronizando(false)
  }

  async function loadDelivery() {
    setLoadingD(true)
    const { start, end } = rangeFin(periodoD, custIni, custFim)
    const pedRes = await fetchAll(() => {
      let q = supabase.from('pedidos_delivery').select('origem, total, subtotal, taxa_entrega')
        .neq('status', 'cancelado').order('created_at', { ascending: false })
      if (start) q = q.gte('created_at', start)
      if (end)   q = q.lt('created_at', end)
      return q
    })
    setPedidos(pedRes.data ?? [])

    // Crédito de indicação/cashback gasto no período (mig 0179). É dinheiro que
    // a loja deu de desconto: entrou no faturamento, mas não chegou em caixa
    // nenhum. Sem esta linha o "líquido recebido" fica maior do que o que de
    // fato caiu na mão.
    let qc = supabase.from('creditos_movimentos').select('tipo, valor').in('tipo', ['debito', 'estorno'])
    if (start) qc = qc.gte('created_at', start)
    if (end)   qc = qc.lt('created_at', end)
    const { data: movs } = await qc
    setCashbackPeriodo((movs ?? []).reduce(
      (acc, m) => acc + (m.tipo === 'debito' ? Number(m.valor) : -Number(m.valor)), 0))

    setLoadingD(false)
  }
  useEffect(() => { loadDelivery() }, [periodoD, custIni, custFim])

  // Busca as semanas do iFood num intervalo [desde, ateh). ateh null = até hoje.
  async function fetchSemanas(desde, ateh) {
    const anuQ = supabase.from('ifood_anuncio').select('semana_ini, valor').eq('empresa_id', empresaId).gte('semana_ini', ymd(desde))
    const impQ = supabase.from('ifood_repasse_semanal').select('*').eq('empresa_id', empresaId).gte('periodo_ini', ymd(desde))
    const antQ = supabase.from('ifood_liquidacao_semanas').select('antecipacao_itens').eq('empresa_id', empresaId)
      .gte('semana_ini', ymd(addDias(desde, -7)))
    const [empRes, adsRes, impRes, pedRes, antRes] = await Promise.all([
      supabase.from('empresas').select('ifood_comissao_pct, ifood_transacao_pct, ifood_entrega_propria').eq('id', empresaId).maybeSingle(),
      ateh ? anuQ.lt('semana_ini', ymd(ateh)) : anuQ,
      ateh ? impQ.lt('periodo_ini', ymd(ateh)) : impQ,
      fetchAll(() => {
        let q = supabase.from('pedidos_delivery')
          .select('created_at, total, subtotal, taxa_entrega, ifood_valores, forma_pagamento')
          .eq('origem', 'ifood').neq('status', 'cancelado')
          .gte('created_at', desde.toISOString()).order('created_at', { ascending: false })
        if (ateh) q = q.lt('created_at', ateh.toISOString())
        return q
      }),
      antQ,
    ])
    const entregaPropria = empRes.data?.ifood_entrega_propria !== false
    setEntregaPropria(entregaPropria)
    const rates = { comissao: empRes.data?.ifood_comissao_pct, transacao: empRes.data?.ifood_transacao_pct, entregaPropria }
    const adMap = {}; for (const a of (adsRes.data ?? [])) adMap[a.semana_ini] = Number(a.valor || 0)
    const impMap = {}; for (const r of (impRes.data ?? [])) impMap[r.periodo_ini] = r
    // A API de antecipação traz um item por período: a taxa, o que de fato caiu
    // e a data real do crédito (a de liquidação é o prazo normal, D+30).
    const antMap = {}
    for (const l of (antRes.data ?? [])) for (const it of (l.antecipacao_itens ?? [])) {
      const a = (antMap[it.periodo_ini] ??= { taxa: 0, liquido: 0, pagamento: null })
      a.taxa += Number(it.taxa || 0)
      a.liquido += Number(it.liquido || 0)
      a.pagamento ??= it.pagamento
    }

    const grupos = {}
    for (const p of (pedRes.data ?? [])) {
      const per = periodoIfood(new Date(p.created_at)); const k = ymd(per.ini)
      ;(grupos[k] || (grupos[k] = { per, peds: [] })).peds.push(p)
    }
    const hoje = new Date(); hoje.setHours(0, 0, 0, 0)
    const arr = Object.values(grupos).map(g => {
      const pagamento = addDias(g.per.seg, 9) // segunda da semana + 9 = quarta seguinte
      return {
        iniYMD: ymd(g.per.ini), inicio: g.per.ini, fim: g.per.fim, pagamento,
        situacao: pagamento <= hoje ? 'pago' : 'em aberto',
        liq: calcIfoodLiquido(g.peds, rates), nped: g.peds.length,
      }
    })
    // semanas com repasse importado mas sem pedidos no banco também aparecem
    for (const k of Object.keys(impMap)) {
      if (arr.some(s => s.iniYMD === k)) continue
      const r = impMap[k]
      const ini = new Date(r.periodo_ini + 'T00:00:00')
      const fim = r.periodo_fim ? new Date(r.periodo_fim + 'T00:00:00') : addDias(ini, 6)
      const pagamento = r.previsao_pagamento ? new Date(r.previsao_pagamento + 'T00:00:00') : addDias(inicioSemana(ini), 9)
      arr.push({ iniYMD: k, inicio: ini, fim, pagamento, situacao: r.situacao || 'pago', liq: calcIfoodLiquido([], rates), nped: 0 })
    }
    arr.sort((a, b) => b.inicio - a.inicio)
    return { arr, adMap, impMap, antMap }
  }

  async function loadSemanas() {
    if (!empresaId) return
    const desde = addDias(inicioSemana(), -7 * (NUM_SEMANAS - 1))
    const { arr, adMap, impMap, antMap } = await fetchSemanas(desde, null)
    setSemanas(arr); setAds(adMap); setRepImp(impMap); setAntec(antMap)
  }
  useEffect(() => { loadSemanas() }, [empresaId])

  // Filtro por mês (só afeta a tabela "Semanas anteriores")
  async function loadSemanasMes(mes) {
    if (!empresaId || !mes) { setSemanasMes(null); return }
    const [y, m] = mes.split('-').map(Number)
    const desde = new Date(y, m - 1, 1); desde.setHours(0, 0, 0, 0)
    const ateh  = new Date(y, m, 1);     ateh.setHours(0, 0, 0, 0)   // início do mês seguinte (exclusivo)
    const { arr, adMap, impMap, antMap } = await fetchSemanas(desde, ateh)
    setSemanasMes(arr)
    setAntec(prev => ({ ...prev, ...antMap }))
    setAds(prev => ({ ...prev, ...adMap }))       // mescla p/ o anúncio/exato bater nas semanas do mês
    setRepImp(prev => ({ ...prev, ...impMap }))
  }
  useEffect(() => { loadSemanasMes(mesFiltro) }, [empresaId, mesFiltro])

  // Quem entrega no iFood. Muda o que a loja recebe: com entrega parceira a taxa
  // de entrega é do entregador do iFood e não volta no repasse.
  async function salvarEntregaPropria(v) {
    setEntregaPropria(v)
    if (!empresaId) return
    await supabase.from('empresas').update({ ifood_entrega_propria: v }).eq('id', empresaId)
    await loadSemanas()
    if (mesFiltro) await loadSemanasMes(mesFiltro)
  }

  async function salvarAnuncio(iniYMD, val) {
    setAds(prev => ({ ...prev, [iniYMD]: val }))
    await supabase.from('ifood_anuncio').upsert(
      { empresa_id: empresaId, semana_ini: iniYMD, valor: val, atualizado_em: new Date().toISOString() },
      { onConflict: 'empresa_id,semana_ini' })
  }

  async function onImportarPdf(e) {
    const file = e.target.files?.[0]
    if (fileRef.current) fileRef.current.value = ''
    if (!file || !empresaId) return
    setImporting(true); setImportMsg(null)
    try {
      const { parseRepassePdf } = await import('../lib/ifoodRepassePdf')
      const r = await parseRepassePdf(file)
      if (!r.periodo_ini || !(r.valor_repasse > 0)) throw new Error('Não consegui ler o valor do repasse nesse PDF.')
      const { data: salvo, error: upErr } = await supabase.from('ifood_repasse_semanal').upsert({
        empresa_id: empresaId, periodo_ini: r.periodo_ini, periodo_fim: r.periodo_fim,
        previsao_pagamento: r.previsao_pagamento, situacao: r.situacao,
        vendas: r.vendas, anuncio: r.anuncio, valor_repasse: r.valor_repasse,
        comissoes: r.comissoes, promocoes: r.promocoes, recebido_direto: r.recebido_direto,
        importado_em: new Date().toISOString(),
      }, { onConflict: 'empresa_id,periodo_ini' }).select().maybeSingle()
      if (upErr) throw new Error(`Não consegui salvar o repasse: ${upErr.message}`)
      if (!salvo) throw new Error('O repasse não foi salvo (sem permissão pra gravar nesta loja). Confira se você está logado na loja certa.')
      // guarda o anúncio junto (pra também alimentar a estimativa)
      if (r.anuncio > 0) await salvarAnuncio(r.periodo_ini, r.anuncio)
      setImportMsg({ tipo: 'ok', txt: `Repasse de ${r.periodo_ini.split('-').reverse().join('/')} importado — R$ ${r.valor_repasse.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} (exato).` })
      await loadSemanas()
      await loadSemanasMes(mesFiltro)
    } catch (err) {
      setImportMsg({ tipo: 'erro', txt: err.message || 'Falha ao ler o PDF.' })
    }
    setImporting(false)
  }

  // Taxa de antecipação da semana (0 quando a loja não antecipa).
  const taxaAntDe = s => Number(antec[s.iniYMD]?.taxa || 0)
  // O que o iFood apurou na semana: PDF/API quando existe, senão estimativa − anúncio.
  const apuradoDe = s => repImp[s.iniYMD] ? Number(repImp[s.iniYMD].valor_repasse) : s.liq.repasse - (ads[s.iniYMD] || 0)
  // a receber = o que CAI na conta. Antecipou, cai menos: desconta a taxa.
  const aReceberDe = s => apuradoDe(s) - taxaAntDe(s)
  const ehExato = s => !!repImp[s.iniYMD]
  // De onde veio o número exato: a API do iFood (automático) ou o PDF importado.
  // A diferença importa pro dono: "do iFood" ele não precisa fazer nada; "PDF"
  // foi ele que trouxe; e sem nenhum dos dois é estimativa.
  const rotuloExato = s => (repImp[s.iniYMD]?.fonte === 'api' ? 'do iFood ✔' : 'exato ✔')

  // Vendas por canal próprio
  const pedWA  = pedidos.filter(p => p.origem === 'whatsapp')
  const pedApp = pedidos.filter(p => p.origem === 'app')
  const pedCat = pedidos.filter(p => !p.origem || p.origem === 'cardapio')
  const soma = arr => arr.reduce((s, p) => s + Number(p.total || 0), 0)
  const somaTaxa = arr => arr.reduce((s, p) => s + Number(p.taxa_entrega || 0), 0)
  const volTotal = soma(pedWA) + soma(pedApp) + soma(pedCat)
  const taxaTotal = somaTaxa(pedWA) + somaTaxa(pedApp) + somaTaxa(pedCat)

  const atual = semanas[0]
  const anteriores = semanas.slice(1)

  // iFood JÁ recebido = dinheiro na mão (entrega) + repasses das semanas já pagas (a receber na quarta NÃO entra)
  const ifoodRecebido = semanas.reduce((s, w) => {
    const transf = w.situacao === 'pago' ? aReceberDe(w) : 0   // repasse que já caiu no banco
    const mao = Number(w.liq?.recebidoEntrega || 0)            // dinheiro/cartão recebido na entrega
    return s + transf + mao
  }, 0)
  const liquidoProprios = volTotal - taxaTotal
  const liquidoGeral = liquidoProprios + ifoodRecebido

  // Opções do filtro de mês (últimos 8 meses) — só afeta a tabela "Semanas anteriores"
  const mesesOpcoes = (() => {
    const arr = []; const now = new Date()
    for (let i = 0; i < 8; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
      arr.push([`${d.getFullYear()}-${pad(d.getMonth() + 1)}`, d.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })])
    }
    return arr
  })()
  const labelMes = mesFiltro ? (mesesOpcoes.find(([v]) => v === mesFiltro)?.[1] || mesFiltro) : ''

  // Renderiza uma linha de semana (usada nas "anteriores" e no filtro por mês)
  const renderSemanaRow = s => {
    const aberta = !!abertoAnt[s.iniYMD]
    return (
      <div key={s.iniYMD} style={{ borderBottom: '1px solid var(--border)' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto auto', gap: 12, alignItems: 'center', padding: '12px 0' }}>
          <div onClick={() => setAbertoAnt(m => ({ ...m, [s.iniYMD]: !m[s.iniYMD] }))} style={{ cursor: 'pointer', userSelect: 'none' }}>
            <div style={{ fontSize: 13.5, fontWeight: 700 }}>
              <span style={{ display: 'inline-block', width: 14, color: 'var(--text-muted)', transform: aberta ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }}>▶</span>
              {ddmm(s.inicio)} a {ddmm(s.fim)}
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2, marginLeft: 14 }}>
              {s.situacao === 'pago'
                ? <>✅ pago em {ddmm(antec[s.iniYMD]?.pagamento ? new Date(antec[s.iniYMD].pagamento + 'T00:00:00') : s.pagamento)}</>
                : <>🕒 cai {ddmm(s.pagamento)}</>} · {s.nped} pedidos
              {taxaAntDe(s) > 0 && <> · antecipação − {fmtBRL(taxaAntDe(s))}</>}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, visibility: ehExato(s) ? 'hidden' : 'visible' }}>
            <span title="Anúncio da semana" style={{ fontSize: 11, color: 'var(--text-muted)' }}>📢</span>
            <AnuncioInput small valor={ads[s.iniYMD] || 0} onSalvar={v => salvarAnuncio(s.iniYMD, v)} />
          </div>
          <div style={{ textAlign: 'right', minWidth: 110 }}>
            <div style={{ fontSize: 16, fontWeight: 800, color: '#16a34a' }}>{ehExato(s) ? '' : '≈ '}{fmtBRL(aReceberDe(s))}</div>
            <div style={{ fontSize: 10, color: ehExato(s) ? 'var(--success)' : 'var(--text-muted)' }}>{ehExato(s) ? rotuloExato(s) : (ads[s.iniYMD] > 0 ? 'a receber' : 'informe o anúncio')}</div>
          </div>
        </div>
        {aberta && (
          <div style={{ marginLeft: 14, paddingBottom: 6 }}>
            <QuebraRepasse s={s} rep={repImp[s.iniYMD]} anuncio={ads[s.iniYMD] || 0} aReceber={aReceberDe(s)} antecipacao={taxaAntDe(s)} />
            {repImp[s.iniYMD]?.fonte === 'api' && <PedidosDaSemanaIfood empresaId={empresaId} periodoIni={s.iniYMD} />}
          </div>
        )}
      </div>
    )
  }

  return (
    <div>
      <div className="page-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <h1>Financeiro</h1>
        {aba === 'recebimentos' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {periodoD === 'custom' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-muted)' }}>
              <input type="date" value={custIni} max={custFim || ymd(new Date())}
                onChange={e => { setCustIni(e.target.value); if (e.target.value > custFim) setCustFim(e.target.value) }}
                style={inpDate} />
              <span>até</span>
              <input type="date" value={custFim} min={custIni} max={ymd(new Date())}
                onChange={e => setCustFim(e.target.value)} style={inpDate} />
            </div>
          )}
          <div style={{ display: 'flex', gap: 6, background: 'var(--card-bg, var(--bg))', border: '1px solid var(--border)', borderRadius: 999, padding: 4 }}>
            {PERIODOS.map(([id, lb]) => (
              <button key={id} type="button" onClick={() => setPeriodoD(id)}
                style={{ padding: '6px 14px', borderRadius: 999, border: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 700,
                  background: periodoD === id ? 'var(--primary)' : 'transparent', color: periodoD === id ? '#fff' : 'var(--text-muted)' }}>
                {lb}
              </button>
            ))}
          </div>
        </div>
        )}
      </div>

      {/* Abas do Financeiro */}
      <div style={{ display: 'flex', gap: 6, marginBottom: 20, flexWrap: 'wrap' }}>
        {[['recebimentos', '💵 Recebimentos'], ['lucro', '📊 Despesas & Lucro'],['fiado', '🧾 Fiado'],
          // Só pra quem tem loja conectada no iFood (syncIfood null = não tem).
          ...(syncIfood ? [['ifood', '🧾 Conciliação iFood']] : [])].map(([id, lb]) => (
          <button key={id} type="button" onClick={() => trocarAba(id)}
            style={{ padding: '8px 16px', borderRadius: 10, border: '1px solid var(--border)', cursor: 'pointer', fontSize: 13.5, fontWeight: 700,
              background: aba === id ? 'var(--primary)' : 'var(--card, var(--bg))', color: aba === id ? '#fff' : 'var(--text)' }}>
            {lb}
          </button>
        ))}
      </div>

      {aba === 'lucro' && <DespesasLucro empresaId={empresaId} onAbrirFiado={() => trocarAba('fiado')} />}

      {aba === 'fiado' && <ClientesFiado empresaId={empresaId} />}

      {aba === 'ifood' && <ConciliacaoIfood empresaId={empresaId} />}

      {aba === 'recebimentos' && (<>

      {/* ── iFOOD — A RECEBER NA QUARTA (semana atual) ── */}
      {atual && atual.nped > 0 && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: 1, marginBottom: 12 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}><IfoodIcon size={18} /> iFood — a receber na quarta ({ddmm(atual.pagamento)})</span>
            {ehExato(atual)
              ? <span
                  title={repImp[atual.iniYMD]?.fonte === 'api'
                    ? 'Valor exato, que veio direto do iFood — atualiza sozinho todo dia.'
                    : 'Valor exato, do PDF de repasse que você importou.'}
                  style={{ ...badge, color: 'var(--success)', borderColor: 'var(--success)' }}>{rotuloExato(atual)}</span>
              : <span title="Vendas e taxas calculadas dos seus pedidos; o anúncio você informa. Importe o PDF do repasse pra ficar exato." style={badge}>estimado ⓘ</span>}
            <span style={{ flex: 1 }} />
            <input ref={fileRef} type="file" accept=".pdf" onChange={onImportarPdf} style={{ display: 'none' }} />
            <button type="button" onClick={() => fileRef.current?.click()} disabled={importing}
              style={{ fontSize: 11, fontWeight: 700, color: 'var(--primary)', background: 'transparent', border: '1px solid var(--primary)', borderRadius: 20, padding: '4px 12px', cursor: 'pointer', textTransform: 'none', letterSpacing: 0 }}>
              {importing ? 'Lendo PDF…' : '📄 Importar PDF do repasse'}
            </button>
          </div>
          {/* Quem entrega — muda se a taxa de entrega volta ou não pra loja */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12, padding: '10px 14px', background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 10 }}>
            <div style={{ flex: '1 1 220px', minWidth: 180 }}>
              <div style={{ fontSize: 13, fontWeight: 700 }}>🛵 Quem entrega no iFood?</div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                {entregaPropria
                  ? 'Seu motoboy — a taxa de entrega volta no repasse.'
                  : 'Entregador do iFood — a taxa de entrega é dele, não entra no seu repasse.'}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6, background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 999, padding: 3 }}>
              {[[true, 'Meu motoboy'], [false, 'Motoboy do iFood']].map(([v, lb]) => (
                <button key={String(v)} type="button" onClick={() => salvarEntregaPropria(v)}
                  style={{ padding: '6px 13px', borderRadius: 999, border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap',
                    background: entregaPropria === v ? 'var(--primary)' : 'transparent', color: entregaPropria === v ? '#fff' : 'var(--text-muted)' }}>
                  {lb}
                </button>
              ))}
            </div>
          </div>
          {/* Repasse automático pela API do iFood. Diz em uma linha se o número
              exato está chegando sozinho, se o iFood ainda não liberou (aí o PDF
              continua sendo o caminho) ou se a última busca falhou. */}
          {syncIfood && (() => {
            const quando = syncIfood.syncEm ? (() => {
              const d = new Date(syncIfood.syncEm)
              const hoje = new Date()
              const hh = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
              return d.toDateString() === hoje.toDateString() ? `hoje às ${hh}` : `${ddmm(d)} às ${hh}`
            })() : null
            const cfg = {
              ok: { icone: '🔄', cor: 'var(--success)', txt: <>Repasse automático do iFood ligado{quando ? <> · atualizado {quando}</> : null}</>, botao: 'Atualizar agora' },
              sem_permissao: { icone: '⏳', cor: 'var(--text-muted)', txt: <>Repasse automático: o iFood ainda está liberando pra sua loja. Enquanto isso, importe o PDF do repasse.</>, botao: 'Tentar agora' },
              erro: { icone: '⚠️', cor: '#b45309', txt: <>Não consegui buscar o repasse no iFood na última tentativa{quando ? <> ({quando})</> : null}.</>, botao: 'Tentar de novo' },
            }[syncIfood.status] ?? { icone: '🔄', cor: 'var(--text-muted)', txt: <>Repasse automático do iFood: ainda não buscou nenhuma semana.</>, botao: 'Buscar agora' }
            return (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12, padding: '9px 14px', background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 10 }}>
                <span style={{ flex: '1 1 240px', fontSize: 12.5, lineHeight: 1.45, color: cfg.cor }}>{cfg.icone} {cfg.txt}</span>
                <button type="button" onClick={atualizarRepasseIfood} disabled={sincronizando}
                  style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--primary)', background: 'transparent', border: '1px solid var(--primary)', borderRadius: 20, padding: '4px 12px', cursor: sincronizando ? 'wait' : 'pointer', whiteSpace: 'nowrap' }}>
                  {sincronizando ? 'Buscando no iFood…' : cfg.botao}
                </button>
              </div>
            )
          })()}
          {importMsg && (
            <div style={{ marginBottom: 12, padding: '10px 14px', borderRadius: 10, fontSize: 12.5, lineHeight: 1.5,
              background: importMsg.tipo === 'ok' ? 'rgba(22,163,74,.10)' : 'rgba(239,68,68,.10)',
              border: `1px solid ${importMsg.tipo === 'ok' ? 'rgba(22,163,74,.4)' : 'rgba(239,68,68,.4)'}` }}>
              {importMsg.tipo === 'ok' ? '✅ ' : '⚠️ '}{importMsg.txt}
            </div>
          )}
          <div style={{ background: 'var(--card)', border: '1px solid #16a34a', borderRadius: 12, padding: '4px 20px', marginBottom: 20 }}>
            {/* Headline (sempre visível) — clica pra abrir a quebra */}
            <div onClick={() => setAbertoAtual(v => !v)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '14px 0', cursor: 'pointer', userSelect: 'none' }}>
              <div>
                <div style={{ fontSize: 15, fontWeight: 800 }}>
                  <span style={{ display: 'inline-block', width: 15, color: 'var(--text-muted)', transform: abertoAtual ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }}>▶</span>
                  = A receber na quarta
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3, marginLeft: 15 }}>
                  {ddmm(atual.inicio)} a {ddmm(atual.fim)} · {ehExato(atual) ? (repImp[atual.iniYMD].situacao || 'em aberto') : 'em aberto'} · {atual.nped} pedido{atual.nped !== 1 ? 's' : ''}
                </div>
              </div>
              <span style={{ fontSize: 24, fontWeight: 900, color: '#16a34a', whiteSpace: 'nowrap' }}>{ehExato(atual) ? '' : '≈ '}{fmtBRL(aReceberDe(atual))}</span>
            </div>
            {!ehExato(atual) && !(ads[atual.iniYMD] > 0) && (
              <div style={{ fontSize: 11.5, color: '#f59e0b', padding: '0 0 12px', marginLeft: 15 }}>⚠️ Informe o anúncio (toque pra abrir) ou importe o PDF do repasse — senão o valor fica alto.</div>
            )}
            {/* Quebra (abre na seta) */}
            {abertoAtual && (
              <div style={{ borderTop: '1px solid var(--border)', paddingTop: 2 }}>
                {ehExato(atual) ? (
                  <>
                    <QuebraRepasse rep={repImp[atual.iniYMD]} aReceber={aReceberDe(atual)} antecipacao={taxaAntDe(atual)} semTotal />
                    {repImp[atual.iniYMD]?.fonte === 'api' && <PedidosDaSemanaIfood empresaId={empresaId} periodoIni={atual.iniYMD} />}
                  </>
                ) : (
                  <>
                    <Linha label={atual.liq.freteIfood > 0 ? 'Vendas (só os itens)' : 'Vendas (itens + entrega)'} valor={fmtBRL(atual.liq.vendasOnline)} />
                    {atual.liq.freteIfood > 0 && (
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', padding: '0 0 10px', marginTop: -6 }}>
                        fora {fmtBRL(atual.liq.freteIfood)} de taxa de entrega — o cliente pagou, mas é do entregador do iFood
                      </div>
                    )}
                    <Linha label="− Comissão + taxa" valor={`− ${fmtBRL(atual.liq.comissaoOnline)}`} cor="var(--danger)" />
                    <Linha label="− Promoções (seus cupons)" valor={`− ${fmtBRL(atual.liq.promocoesOnline)}`} cor="var(--danger)" />
                    {Math.abs(atual.liq.acertoEntrega) >= 0.01 && (
                      <Linha label="Pagos na entrega (incentivo iFood − taxas)" valor={`${atual.liq.acertoEntrega < 0 ? '− ' : '+ '}${fmtBRL(Math.abs(atual.liq.acertoEntrega))}`} cor={atual.liq.acertoEntrega < 0 ? 'var(--danger)' : undefined} />
                    )}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '11px 0 14px' }}>
                      <div>
                        <div style={{ fontSize: 13.5, color: 'var(--danger)' }}>− 📢 Anúncios <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>(você informa — o iFood cobra à parte)</span></div>
                        <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>pegue no "Pacote de anúncios" do app do iFood</div>
                      </div>
                      <AnuncioInput valor={ads[atual.iniYMD] || 0} onSalvar={v => salvarAnuncio(atual.iniYMD, v)} />
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Já na sua mão (recebido na entrega — semana atual) */}
          {atual.liq.recebidoEntrega > 0 && (
            <div style={{ background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 12, padding: '4px 20px', marginBottom: 24 }}>
              <div onClick={() => setEntExp(v => !v)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '14px 0', cursor: 'pointer', userSelect: 'none' }}>
                <div style={{ fontSize: 14, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ display: 'inline-block', width: 14, color: 'var(--text-muted)', transform: entExp ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }}>▶</span>
                  <IfoodIcon size={16} /> Recebido na entrega iFood <span style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 400 }}>· esta semana · toque pra abrir</span>
                </div>
                <span style={{ fontSize: 20, fontWeight: 900 }}>{fmtBRL(atual.liq.recebidoEntrega)}</span>
              </div>
              {entExp && (
                <div style={{ margin: '2px 0 12px 20px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {Object.entries(atual.liq.entregaForma).sort((a, b) => b[1].total - a[1].total).map(([forma, d]) => (
                    <div key={forma} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: 'var(--text-muted)' }}>
                      <span>{FORMA_ENTREGA_LABEL[forma] || forma} <span style={{ fontSize: 11.5 }}>· {d.qtd} pedido{d.qtd !== 1 ? 's' : ''}</span></span>
                      <strong style={{ color: 'var(--text)' }}>{fmtBRL(d.total)}</strong>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* ── SEMANAS ANTERIORES (com filtro por mês) ── */}
      {semanas.length > 0 && (() => {
        // a semana atual já aparece no card "a receber na quarta" — tira da lista pra não duplicar
        const lista = (mesFiltro ? (semanasMes || []) : anteriores).filter(s => s.iniYMD !== atual?.iniYMD)
        const totalMes = lista.reduce((a, s) => a + aReceberDe(s), 0)
        return (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: 1 }}>
              {mesFiltro ? `Repasses de ${labelMes}` : 'Semanas anteriores'}
            </span>
            <span style={{ flex: 1 }} />
            <select value={mesFiltro} onChange={e => setMesFiltro(e.target.value)}
              style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)', background: 'var(--input-bg, var(--bg))', border: '1px solid var(--border)', borderRadius: 8, padding: '5px 10px', cursor: 'pointer', textTransform: 'capitalize' }}>
              <option value="">Recentes</option>
              {mesesOpcoes.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          {lista.length > 0 ? (
            <div style={{ background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 12, padding: '2px 16px', marginBottom: mesFiltro ? 10 : 28 }}>
              {lista.map(renderSemanaRow)}
            </div>
          ) : (
            <div style={{ background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 12, padding: '20px 16px', marginBottom: 28, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
              Nenhum repasse do iFood em {labelMes}.
            </div>
          )}
          {mesFiltro && lista.length > 0 && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 4px', marginBottom: 28 }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-muted)' }}>Total do mês ({lista.length} semana{lista.length !== 1 ? 's' : ''})</span>
              <strong style={{ fontSize: 18, fontWeight: 900, color: '#16a34a' }}>{fmtBRL(totalMes)}</strong>
            </div>
          )}
        </>
        )
      })()}

      {/* ── VENDAS POR CANAL PRÓPRIO ── */}
      <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: 1, marginBottom: 12 }}>
        Vendas por canal próprio
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10, marginBottom: 24, alignItems: 'start' }}>
        {[
          { key: 'wa',  label: 'WhatsApp',     peds: pedWA,  cor: '#25d366' },
          { key: 'app', label: 'App / Portal', peds: pedApp, cor: '#f97316' },
          { key: 'cat', label: 'Catálogo',     peds: pedCat, cor: 'var(--primary)' },
        ].map(({ key, label, peds, cor }) => {
          const vol = soma(peds), taxa = somaTaxa(peds), liq = vol - taxa, aberto = !!abertoCanal[key]
          return (
          <div key={key} style={{ background: 'var(--card)', border: '1px solid var(--border)', borderLeft: `4px solid ${cor}`, borderRadius: 12, padding: '14px 16px' }}>
            <div onClick={() => setAbertoCanal(m => ({ ...m, [key]: !m[key] }))} style={{ cursor: 'pointer', userSelect: 'none' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6, textTransform: 'uppercase' }}>
                <span style={{ display: 'inline-block', width: 13, color: 'var(--text-muted)', transform: aberto ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }}>▶</span>
                {label}
              </div>
              <div style={{ fontSize: 20, fontWeight: 900, color: '#16a34a' }}>{fmtBRL(liq)}</div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>{peds.length} pedido{peds.length !== 1 ? 's' : ''} · líquido</div>
            </div>
            {aberto && (
              <div style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, color: 'var(--text-muted)' }}>
                  <span>Total (com taxa)</span><strong style={{ color: 'var(--text)' }}>{fmtBRL(vol)}</strong>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, color: 'var(--danger)' }}>
                  <span>− Taxa de entrega</span><strong>− {fmtBRL(taxa)}</strong>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, fontWeight: 800, paddingTop: 4, borderTop: '1px dashed var(--border)' }}>
                  <span>= Líquido (mercadoria)</span><strong style={{ color: '#16a34a' }}>{fmtBRL(liq)}</strong>
                </div>
              </div>
            )}
          </div>
          )
        })}
        <div style={{ background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 12, padding: '14px 16px' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6, textTransform: 'uppercase' }}>Total líquido recebido</div>
          <div style={{ fontSize: 20, fontWeight: 900, color: '#16a34a' }}>{fmtBRL(liquidoGeral)}</div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>canais próprios + iFood já recebido</div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span>próprios <strong style={{ color: 'var(--text)' }}>{fmtBRL(liquidoProprios)}</strong></span>
            <span><IfoodIcon size={11} /> iFood recebido <strong style={{ color: 'var(--text)' }}>{fmtBRL(ifoodRecebido)}</strong></span>
            {cashbackPeriodo > 0 && (
              <span title="Crédito que os clientes gastaram. Entrou no faturamento, mas não chegou em caixa nenhum — é desconto que a loja deu.">
                🎟️ cashback usado <strong style={{ color: 'var(--danger)' }}>− {fmtBRL(cashbackPeriodo)}</strong>
              </span>
            )}
          </div>
        </div>
      </div>

      {loadingD && <p style={{ color: 'var(--text-muted)' }}>Carregando…</p>}
      </>)}
    </div>
  )
}

const inpDate = { padding: '5px 8px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--input-bg, var(--bg))', color: 'var(--text)' }
const badge = { fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', border: '1px solid var(--border)', borderRadius: 20, padding: '2px 8px', cursor: 'help', textTransform: 'none', letterSpacing: 0 }

function Linha({ label, valor, cor }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '11px 0', borderBottom: '1px solid var(--border)' }}>
      <span style={{ fontSize: 13.5, color: cor || 'var(--text)' }}>{label}</span>
      <strong style={{ fontSize: 14, color: cor || 'var(--text)' }}>{valor}</strong>
    </div>
  )
}

// Quebra do repasse iFood de uma semana.
// - PDF importado (rep) → valores EXATOS do repasse (batem centavo com o iFood)
// - sem PDF → estimativa dos pedidos (s.liq) + anúncio digitado
function QuebraRepasse({ s, rep, anuncio = 0, aReceber, semTotal, antecipacao = 0 }) {
  const exato = !!rep
  let vendas, comissoes, promocoes, anuncios, recebidoDireto = 0, ajuste = 0
  if (exato) {
    vendas         = Number(rep.vendas || 0)
    comissoes      = Number(rep.comissoes || 0)
    promocoes      = Number(rep.promocoes || 0)
    anuncios       = Number(rep.anuncio || 0)
    recebidoDireto = Number(rep.recebido_direto || 0)
    // resíduo pra fechar EXATO no repasse (cancelamentos, ajustes, arredondamentos)
    // o ajuste fecha contra o APURADO; a antecipação entra depois, na própria linha
    ajuste = (aReceber + antecipacao) - (vendas - comissoes - promocoes - anuncios - recebidoDireto)
  } else {
    vendas    = s.liq.vendasOnline
    comissoes = s.liq.comissaoOnline
    promocoes = s.liq.promocoesOnline
    anuncios  = anuncio
  }
  return (
    <>
      <Linha label="Vendas (itens + entrega)" valor={fmtBRL(vendas)} />
      <Linha label="− Comissão + taxa" valor={`− ${fmtBRL(comissoes)}`} cor="var(--danger)" />
      <Linha label="− Promoções (seus cupons)" valor={`− ${fmtBRL(promocoes)}`} cor="var(--danger)" />
      <Linha label="− 📢 Anúncios" valor={`− ${fmtBRL(anuncios)}`} cor="var(--danger)" />
      {!exato && Math.abs(s.liq.acertoEntrega) >= 0.01 && (
        <Linha label="Pagos na entrega (incentivo iFood − taxas)" valor={`${s.liq.acertoEntrega < 0 ? '− ' : '+ '}${fmtBRL(Math.abs(s.liq.acertoEntrega))}`} cor={s.liq.acertoEntrega < 0 ? 'var(--danger)' : undefined} />
      )}
      {exato && recebidoDireto > 0 && (
        <Linha label="− Já recebido na entrega" valor={`− ${fmtBRL(recebidoDireto)}`} cor="var(--danger)" />
      )}
      {exato && Math.abs(ajuste) >= 0.01 && (
        <Linha label={ajuste >= 0 ? '+ Ajustes' : '− Ajustes / débitos'}
          valor={`${ajuste >= 0 ? '+' : '−'} ${fmtBRL(Math.abs(ajuste))}`}
          cor={ajuste >= 0 ? 'var(--success)' : 'var(--danger)'} />
      )}
      {antecipacao > 0 && (
        <Linha label="− Taxa de antecipação (receber antes)" valor={`− ${fmtBRL(antecipacao)}`} cor="var(--danger)" />
      )}
      {!semTotal && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '11px 0 4px' }}>
          <span style={{ fontSize: 13.5, fontWeight: 800 }}>= {exato ? 'Repasse' : 'A receber'}</span>
          <strong style={{ fontSize: 15, fontWeight: 900, color: '#16a34a' }}>{exato ? '' : '≈ '}{fmtBRL(aReceber)}</strong>
        </div>
      )}
    </>
  )
}

// Pedido por pedido da semana, com o que sobrou EXATO de cada um — só pra semana
// que veio da API do iFood (é de lá que saem os lançamentos por pedido; PDF e
// estimativa não têm esse nível).
//
// O líquido do pedido é a soma de todos os lançamentos dele: venda + ajuda do
// iFood − comissão − taxas. Conferido com o saldo que o próprio iFood informa
// por pedido (billingSummary.saleBalance): R$ 50,71 nos dois.
//
// Carrega só quando a semana é aberta: uma semana cheia do Zebu passa de 3 mil
// lançamentos, e isso não pode pesar a tela de quem só olhou o total.
const VISIVEIS_INICIO = 30

function PedidosDaSemanaIfood({ empresaId, periodoIni }) {
  const [linhas, setLinhas] = useState(null)   // null = carregando
  const [foraDePedido, setForaDePedido] = useState([])
  const [todos, setTodos] = useState(false)
  const [erro, setErro] = useState(null)

  useEffect(() => {
    if (!empresaId || !periodoIni) return
    let vivo = true
    ;(async () => {
      try {
        const { data: evs, error: errEvs } = await fetchAll(() => supabase.from('ifood_eventos_financeiros')
          .select('id, nome, valor, impacta_repasse, referencia_tipo, referencia_id, referencia_em, bruto')
          .eq('empresa_id', empresaId).eq('periodo_ini', periodoIni).order('id'))
        if (errEvs) throw new Error(errEvs.message)

        const porPedido = new Map()
        const fora = new Map()
        for (const e of (evs ?? [])) {
          // Lançamento pendente ainda não conta (guia de mapeamento do iFood).
          if (String(e.bruto?.status ?? '').toUpperCase() === 'PENDING') continue
          const v = Number(e.valor || 0)
          if (e.referencia_tipo === 'ORDER' && e.referencia_id) {
            const p = porPedido.get(e.referencia_id) ?? {
              id: e.referencia_id, em: e.referencia_em, venda: 0, ajuda: 0, taxas: 0, liquido: 0, naLoja: 0,
            }
            if (e.nome === 'ORDER_PAYMENT') { p.venda += v; if (e.impacta_repasse === false) p.naLoja += v }
            else if (e.nome === 'IFOOD_SUBSIDY') p.ajuda += v
            else if (v < 0) p.taxas += v
            // Líquido oficial do iFood (saleBalance) = só o que impacta o repasse.
            // O que o cliente pagou direto na maquininha da loja fica de fora — já
            // está com a loja — e aparece à parte como "pago na loja".
            if (e.impacta_repasse !== false) p.liquido += v
            porPedido.set(e.referencia_id, p)
          } else {
            // Anúncio e outras cobranças da semana que não são de um pedido
            fora.set(e.nome, (fora.get(e.nome) ?? 0) + v)
          }
        }

        // Número e cliente vêm do nosso pedido. Pedido de antes da integração
        // (ou de outra loja do iFood não conectada) aparece só com o código.
        const ids = [...porPedido.keys()]
        const nossos = new Map()
        for (let i = 0; i < ids.length; i += 150) {
          const { data } = await supabase.from('pedidos_delivery')
            .select('ifood_order_id, ifood_display_id, numero_pedido, cliente_nome, created_at')
            .eq('empresa_id', empresaId).in('ifood_order_id', ids.slice(i, i + 150))
          for (const p of (data ?? [])) nossos.set(p.ifood_order_id, p)
        }

        const lista = [...porPedido.values()].map(p => {
          const n = nossos.get(p.id)
          return {
            ...p,
            numero: n?.ifood_display_id ? `#${n.ifood_display_id}` : `…${String(p.id).slice(-6)}`,
            cliente: n?.cliente_nome ?? null,
            em: n?.created_at ?? p.em,
          }
        }).sort((a, b) => String(b.em ?? '').localeCompare(String(a.em ?? '')))

        if (!vivo) return
        setLinhas(lista)
        setForaDePedido([...fora.entries()].map(([nome, valor]) => ({ nome, valor })))
      } catch (err) {
        if (vivo) { setErro(String(err?.message ?? err)); setLinhas([]) }
      }
    })()
    return () => { vivo = false }
  }, [empresaId, periodoIni])

  if (linhas === null) {
    return <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '8px 0' }}>Carregando os pedidos da semana…</div>
  }
  if (erro) return <div style={{ fontSize: 12, color: 'var(--danger)', padding: '8px 0' }}>Não consegui carregar os pedidos: {erro}</div>
  if (!linhas.length) return null

  const soma = (k) => linhas.reduce((s, p) => s + p[k], 0)
  const visiveis = todos ? linhas : linhas.slice(0, VISIVEIS_INICIO)
  const nomeFora = (n) => (/an.ncio|advertis/i.test(n) ? '📢 Anúncios' : n)
  const cel = { padding: '6px 6px', fontSize: 12, whiteSpace: 'nowrap', textAlign: 'right' }

  return (
    <div style={{ marginTop: 10, borderTop: '1px dashed var(--border)', paddingTop: 10 }}>
      <div style={{ fontSize: 12.5, fontWeight: 800, marginBottom: 6 }}>
        Pedido por pedido <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>· {linhas.length} pedido{linhas.length === 1 ? '' : 's'} · valores do iFood</span>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border)' }}>
              <th style={{ ...cel, textAlign: 'left' }}>Pedido</th>
              <th style={cel}>Venda</th>
              <th style={cel} title="O iFood banca parte do desconto e devolve pra loja">Ajuda iFood</th>
              <th style={cel} title="Comissão, taxa de transação, taxa de serviço e entrega do iFood">Taxas</th>
              <th style={cel} title="Líquido oficial do iFood: soma dos lançamentos que impactam o repasse">Líquido iFood</th>
            </tr>
          </thead>
          <tbody>
            {visiveis.map(p => (
              <tr key={p.id} style={{ borderBottom: '1px solid var(--border)' }}>
                <td style={{ ...cel, textAlign: 'left' }}>
                  <div style={{ fontWeight: 700 }}>{p.numero}{p.naLoja > 0 && <span title="O cliente pagou direto na loja (maquininha/dinheiro/vale) — esse valor não vem no repasse" style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: '#b45309' }}>pago na loja {fmtBRL(p.naLoja)}</span>}</div>
                  <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                    {p.em ? new Date(p.em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''}
                    {p.cliente ? ` · ${p.cliente}` : ''}
                  </div>
                </td>
                <td style={cel}>{fmtBRL(p.venda)}</td>
                <td style={{ ...cel, color: p.ajuda > 0 ? 'var(--success)' : 'var(--text-muted)' }}>{p.ajuda > 0 ? `+ ${fmtBRL(p.ajuda)}` : '—'}</td>
                <td style={{ ...cel, color: 'var(--danger)' }}>{p.taxas < 0 ? `− ${fmtBRL(Math.abs(p.taxas))}` : '—'}</td>
                <td style={{ ...cel, fontWeight: 800, color: '#16a34a' }}>{fmtBRL(p.liquido)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr style={{ fontWeight: 800 }}>
              <td style={{ ...cel, textAlign: 'left' }}>Total dos pedidos</td>
              <td style={cel}>{fmtBRL(soma('venda'))}</td>
              <td style={{ ...cel, color: 'var(--success)' }}>+ {fmtBRL(soma('ajuda'))}</td>
              <td style={{ ...cel, color: 'var(--danger)' }}>− {fmtBRL(Math.abs(soma('taxas')))}</td>
              <td style={{ ...cel, color: '#16a34a' }}>{fmtBRL(soma('liquido'))}</td>
            </tr>
            {foraDePedido.map(f => (
              <tr key={f.nome} style={{ color: f.valor < 0 ? 'var(--danger)' : 'var(--success)' }}>
                <td style={{ ...cel, textAlign: 'left' }} colSpan={4}>{nomeFora(f.nome)} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(da semana, fora de pedido)</span></td>
                <td style={cel}>{f.valor < 0 ? '− ' : '+ '}{fmtBRL(Math.abs(f.valor))}</td>
              </tr>
            ))}
          </tfoot>
        </table>
      </div>
      {linhas.length > VISIVEIS_INICIO && (
        <button type="button" onClick={() => setTodos(t => !t)}
          style={{ marginTop: 8, fontSize: 12, fontWeight: 700, color: 'var(--primary)', background: 'transparent', border: 'none', cursor: 'pointer', padding: 0 }}>
          {todos ? 'Mostrar menos' : `Mostrar todos os ${linhas.length} pedidos`}
        </button>
      )}
      {linhas.some(p => p.naLoja > 0) && (
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6, lineHeight: 1.45 }}>
          "Líquido iFood" é o que o iFood transfere de cada pedido. Nos pedidos <b>pagos na loja</b> o cliente pagou direto na sua maquininha — esse dinheiro já está com você e não entra no repasse.
        </div>
      )}
    </div>
  )
}

// Campo de anúncio por semana (estado local; salva no blur)
function AnuncioInput({ valor, onSalvar, small }) {
  const [v, setV] = useState(valor > 0 ? String(valor).replace('.', ',') : '')
  const [saving, setSaving] = useState(false)
  useEffect(() => { setV(valor > 0 ? String(valor).replace('.', ',') : '') }, [valor])
  async function salvar() {
    setSaving(true)
    await onSalvar(parseValor(v))
    setSaving(false)
  }
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
      <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>R$</span>
      <input value={v} onChange={e => setV(e.target.value)} onBlur={salvar}
        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
        placeholder="0,00" inputMode="decimal"
        style={{ width: small ? 78 : 100, textAlign: 'right', padding: small ? '4px 6px' : '5px 8px', borderRadius: 8,
          border: '1px solid var(--border)', background: 'var(--input-bg, var(--bg))', color: 'var(--danger)', fontWeight: 700, fontSize: small ? 13 : 14 }} />
      {saving && <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>…</span>}
    </div>
  )
}
