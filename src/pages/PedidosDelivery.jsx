import { fwcFetch } from '../lib/appFwc'
import { empresaParaNota } from '../lib/empresaParaNota'
import { useState, useEffect, useCallback, useRef } from 'react'
import { useAuth } from '../hooks/useAuth'
import { supabase, fetchAll } from '../lib/supabaseClient'
import '../components/Page.css'
import './PedidosDelivery.css'
import { imprimirCupom } from '../utils/imprimirCupom'
import { exigeCodigoEntrega, novoCodigoEntrega } from '../lib/codigoEntrega'
import { ehDividido, textoPagamento } from '../lib/pagamentoPartes'
import { IFOOD_COMISSAO_PCT, IFOOD_TRANSACAO_PCT, lojaEntregou } from '../lib/ifoodLiquido'

// Quanto sobra do pedido pra loja.
//
// `taxa_plataforma` está ZERADA em todas as lojas desde 19/11/2026 (mig 0460):
// a porcentagem foi criada pensando num aplicativo próprio da FWC que nunca
// entrou no ar — a cobrança de verdade é mensalidade. Enquanto ficou ligada,
// descontava 5% até da taxa de entrega (dinheiro do motoboy) e de venda em
// dinheiro/PIX na entrega, onde a FWC não encosta no dinheiro. O campo segue
// existindo e editável no Super ADM, pra quando alguma loja de fato pagar %.
//
// iFood é outra conta: o líquido vem do saldo real da API financeira deles.
// iFood PAGO NA ENTREGA são dois dinheiros: o que a loja já recebeu do cliente e o
// que o iFood ainda repassa (incentivo dele menos comissão e taxa de serviço).
// O saldo da API financeira é SÓ o repasse. `previsto` = ainda sem saldo da API.
function partesIfoodEntrega(pedido, ifoodSaldos = {}) {
  const iv = pedido.ifood_valores
  if (pedido.origem !== 'ifood' || !iv || iv.pago_online !== false) return null
  const naMao = Number(pedido.total || 0)
  const saldo = ifoodSaldos[pedido.ifood_order_id]
  if (saldo != null) return { naMao, repasse: Number(saldo), previsto: false }
  const itens = Number(pedido.subtotal || 0)
  const te = lojaEntregou(iv, true) ? Number(pedido.taxa_entrega || 0) : 0
  const doIfood = Number(iv.incentivo_ifood || 0)
  const taxaServico = Math.max(0, naMao - (itens + te - Number(iv.incentivo_loja || 0) - doIfood))
  return { naMao, repasse: doIfood - IFOOD_COMISSAO_PCT * itens - taxaServico, previsto: true }
}

function calcLiquidoPorPedido(pedido, taxaPlataforma, ifoodSaldos = {}) {
  const total = Number(pedido.total || 0)
  const entrega = partesIfoodEntrega(pedido, ifoodSaldos)
  if (entrega) return entrega.naMao + entrega.repasse
  if (pedido.origem === 'ifood') {
    // Saldo real da API financeira do iFood (disponível após sincronização do dia anterior)
    const saldoReal = ifoodSaldos[pedido.ifood_order_id]
    if (saldoReal != null) return Number(saldoReal)
    // Fallback: fórmula calibrada (~99% de precisão) para pedidos sem saldo ainda
    const itens  = Number(pedido.subtotal || 0)
    const te     = Number(pedido.taxa_entrega || 0)
    const iv     = pedido.ifood_valores || {}
    const il     = Number(iv.incentivo_loja || 0)
    const online = !!iv.pago_online
    const daLoja = lojaEntregou(iv, true)
    const com    = IFOOD_COMISSAO_PCT * itens
    const trans  = online ? IFOOD_TRANSACAO_PCT * total : 0
    return online
      ? itens + (daLoja ? te : 0) - il - com - trans
      : total - com   // pedido antigo, sem a marca de pago_online
  }
  return total * (1 - (taxaPlataforma ?? 0) / 100)
}

const TIMER_LIMITE_MS = 7 * 60 * 1000 // 7 minutos
const SUPABASE_URL = 'https://ycytrsqdvrviihkqfvno.supabase.co'
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY ?? ''

// Data de hoje no formato YYYY-MM-DD (fuso local) — usada pra abrir a lista
// já filtrada no dia, batendo com o gestor.
function hojeISO() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const ORIGEM_CONFIG = {
  whatsapp: { label: 'WhatsApp', bg: '#25d366', color: '#fff', borda: '#25d366' },
  cardapio:  { label: 'Cardápio', bg: '#3b82f6', color: '#fff', borda: '#3b82f6' },
  app:       { label: 'App',      bg: '#f97316', color: '#fff', borda: '#f97316' },
  ifood:     { label: 'iFood',    bg: '#ea1d2c', color: '#fff', borda: '#ea1d2c' },
  balcao:    { label: 'Balcão',   bg: '#0891b2', color: '#fff', borda: '#0891b2' },
}

const STATUS_CONFIG = {
  aguardando:    { label: 'Aguardando',       cor: '#f59e0b', bg: '#fef3c7', corDark: '#f59e0b', bgDark: 'rgba(245,158,11,0.15)' },
  confirmado:    { label: 'Confirmado',       cor: '#3b82f6', bg: '#eff6ff', corDark: '#60a5fa', bgDark: 'rgba(59,130,246,0.15)' },
  em_preparo:    { label: 'Em preparo',       cor: '#f97316', bg: '#fff7ed', corDark: '#fb923c', bgDark: 'rgba(249,115,22,0.15)' },
  saiu_entrega:  { label: 'Saiu p/ entrega', cor: '#7c3aed', bg: '#f5f3ff', corDark: '#a78bfa', bgDark: 'rgba(124,58,237,0.15)' },
  entregue:      { label: 'Entregue',         cor: '#10b981', bg: '#ecfdf5', corDark: '#34d399', bgDark: 'rgba(16,185,129,0.15)' },
  cancelado:     { label: 'Cancelado',        cor: '#ef4444', bg: '#fef2f2', corDark: '#f87171', bgDark: 'rgba(239,68,68,0.15)' },
}

const ABAS = [
  { id: 'aguardando', label: 'Aguardando', statuses: ['aguardando'] },
  { id: 'ativos',     label: 'Ativos',     statuses: ['confirmado', 'em_preparo', 'saiu_entrega'] },
  { id: 'concluidos', label: 'Concluídos', statuses: ['entregue'] },
  { id: 'cancelados', label: 'Cancelados', statuses: ['cancelado'] },
]

const CONFIG_KEY = 'venda_delivery_config'
const VIEW_MODE_KEY = 'delivery_view_mode'
const ABA_KEY = 'delivery_aba'
const CONFIG_PADRAO = {
  autoAceitar: false,
  imprimirAuto: false,
  impressoraUrl: '',
  somAtivo: true,
}

function lerConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY)
    return raw ? { ...CONFIG_PADRAO, ...JSON.parse(raw) } : { ...CONFIG_PADRAO }
  } catch {
    return { ...CONFIG_PADRAO }
  }
}

function lerViewMode() {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) || 'tabela'
  } catch {
    return 'tabela'
  }
}

function tocarSom() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.frequency.setValueAtTime(880, ctx.currentTime)
    osc.frequency.setValueAtTime(660, ctx.currentTime + 0.1)
    osc.frequency.setValueAtTime(880, ctx.currentTime + 0.2)
    gain.gain.setValueAtTime(0.3, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5)
    osc.start(ctx.currentTime)
    osc.stop(ctx.currentTime + 0.5)
  } catch {
    // Web Audio não disponível — ignora silenciosamente
  }
}

// Pedido já pago não é cancelado pelo relógio: espera a loja aceitar ou recusar.
const pagoOnline = (p) => p?.pix_status === 'pago' || p?.mp_payment_status === 'approved'

function getTempoRestante(createdAt, aguardandoDesde) {
  const ref = aguardandoDesde ?? createdAt
  const elapsed = Date.now() - new Date(ref).getTime()
  return Math.max(0, TIMER_LIMITE_MS - elapsed)
}

function formatarTempo(ms) {
  const seg = Math.floor(ms / 1000)
  const m = Math.floor(seg / 60)
  const s = seg % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function enderecoCompleto(pedido) {
  const partes = [
    pedido.endereco_rua,
    pedido.endereco_numero,
    pedido.endereco_complemento,
    pedido.endereco_bairro,
    pedido.endereco_cidade,
  ].filter(Boolean)
  return partes.join(', ')
}

function imprimirPedido(pedido) {
  const itens = Array.isArray(pedido.itens) ? pedido.itens : []
  const fmt = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  const dataHora = new Date(pedido.created_at).toLocaleString('pt-BR')
  const num = pedido.numero_pedido ? String(pedido.numero_pedido) : pedido.id.slice(-4).toUpperCase()
  const endereco = enderecoCompleto(pedido)

  const linhasItens = itens.map(it =>
    `<div style="display:flex;justify-content:space-between;margin:2px 0">
       <span>${it.quantidade}x ${it.nome}</span>
       <span>${fmt(it.subtotal)}</span>
     </div>`
  ).join('')

  const troco = pedido.forma_pagamento === 'dinheiro' && pedido.troco_para > 0
    ? `<div style="display:flex;justify-content:space-between"><span>Troco para</span><span>${fmt(pedido.troco_para)}</span></div>`
    : ''

  const obs = pedido.observacoes
    ? `<div class="sep"></div><div style="font-size:11px">Obs: ${pedido.observacoes}</div>`
    : ''

  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  @media print {
    body { width: 80mm; font-family: monospace; font-size: 12px; margin: 0; padding: 8px; }
    h2 { margin: 4px 0; font-size: 16px; }
    .sep { border-top: 1px dashed #000; margin: 6px 0; }
    .total { font-weight: bold; font-size: 14px; }
  }
  body { width: 80mm; font-family: monospace; font-size: 12px; margin: 0; padding: 8px; }
  h2 { margin: 4px 0; font-size: 16px; }
  .sep { border-top: 1px dashed #000; margin: 6px 0; }
  .total { font-weight: bold; font-size: 14px; }
</style>
</head>
<body>
<h2 style="text-align:center">FWC INTER</h2>
<div style="text-align:center;font-size:11px">Pedido #${num}</div>
<div style="text-align:center;font-size:11px">${dataHora}</div>
<div class="sep"></div>
<div>CLIENTE: ${pedido.cliente_nome || '—'}</div>
${pedido.cliente_telefone ? `<div>TEL: ${pedido.cliente_telefone}</div>` : ''}
${endereco ? `<div>END.: ${endereco}</div>` : ''}
<div class="sep"></div>
${linhasItens}
<div class="sep"></div>
${pedido.subtotal != null ? `<div style="display:flex;justify-content:space-between"><span>Subtotal</span><span>${fmt(pedido.subtotal)}</span></div>` : ''}
${pedido.taxa_entrega != null ? `<div style="display:flex;justify-content:space-between"><span>Taxa entrega</span><span>${fmt(pedido.taxa_entrega)}</span></div>` : ''}
<div style="display:flex;justify-content:space-between" class="total"><span>TOTAL</span><span>${fmt(pedido.total)}</span></div>
<div class="sep"></div>
<div>Pagamento: ${ehDividido(pedido) ? textoPagamento(pedido) : (pedido.forma_pagamento?.toUpperCase() || '—')}</div>
${troco}
${obs}
</body>
</html>`

  // Imprime SILENCIOSO pelo app Impressora FWC (sem a janela do Chrome).
  // Só cai no navegador se o app FWC não estiver rodando. (html acima fica de reserva.)
  void html
  imprimirCupom(pedido)
}

// ─────────────────────────────────────────────
// Timer regressivo: renderiza apenas o tempo
// e dispara o callback ao chegar a zero.
// Componente separado para evitar re-render do card inteiro a cada tick.
// ─────────────────────────────────────────────
function TimerRegressivo({ createdAt, aguardandoDesde, onExpirado }) {
  const [restante, setRestante] = useState(() => getTempoRestante(createdAt, aguardandoDesde))
  const expiradoRef = useRef(false)

  useEffect(() => {
    if (restante === 0) {
      if (!expiradoRef.current) {
        expiradoRef.current = true
        onExpirado()
      }
      return
    }
    const id = setTimeout(() => setRestante(getTempoRestante(createdAt, aguardandoDesde)), 500)
    return () => clearTimeout(id)
  }, [restante, createdAt, aguardandoDesde, onExpirado])

  const pct = Math.round((restante / TIMER_LIMITE_MS) * 100)
  const critico = restante < 2 * 60 * 1000

  return (
    <div className="pd-timer">
      <div className="pd-timer-topo">
        <span className={`pd-timer-tempo ${critico ? 'critico' : ''}`}>
          {formatarTempo(restante)}
        </span>
        <span className="pd-timer-label">para aceitar</span>
      </div>
      <div className="pd-timer-barra-bg">
        <div
          className={`pd-timer-barra ${critico ? 'critico' : ''}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

function tempoRelativo(dateStr) {
  const diff = Math.floor((Date.now() - new Date(dateStr)) / 1000)
  if (diff < 60)  return `há ${diff}s`
  if (diff < 3600) return `há ${Math.floor(diff / 60)} min`
  if (diff < 86400) return `há ${Math.floor(diff / 3600)}h`
  return `há ${Math.floor(diff / 86400)}d`
}

function fmt(valor) {
  return Number(valor || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

function StatusBadge({ status }) {
  const cfg = STATUS_CONFIG[status] || {}
  return (
    <span className="pd-badge" style={{ '--badge-cor': cfg.cor, '--badge-bg': cfg.bg }}>
      {cfg.label || status}
    </span>
  )
}

function OrigemBadge({ origem }) {
  const cfg = ORIGEM_CONFIG[origem] ?? ORIGEM_CONFIG.cardapio
  return (
    <span style={{
      background: cfg.bg, color: cfg.color,
      fontSize: 10, fontWeight: 700,
      padding: '2px 7px', borderRadius: 20,
      letterSpacing: '0.03em', flexShrink: 0,
    }}>
      {cfg.label}
    </span>
  )
}

function CardPedido({ pedido, onAtualizarStatus, onCancelar, onImprimirPedido, onExpirado }) {
  const itens = Array.isArray(pedido.itens) ? pedido.itens : []
  const pagamento = ehDividido(pedido) ? textoPagamento(pedido) : (pedido.forma_pagamento || '')
  const origemCfg = ORIGEM_CONFIG[pedido.origem] ?? ORIGEM_CONFIG.cardapio

  return (
    <div className="pd-card" style={{ borderTop: `3px solid ${origemCfg.borda}` }}>
      <div className="pd-card-header">
        <div className="pd-card-header-left">
          <span className="pd-numero">#{pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}</span>
          <OrigemBadge origem={pedido.origem} />
          <StatusBadge status={pedido.status} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="pd-tempo">{tempoRelativo(pedido.created_at)}</span>
          <button
            className="pd-btn-imprimir"
            title="Imprimir pedido"
            onClick={() => onImprimirPedido(pedido)}
            style={{ padding: '3px 7px', fontSize: 13 }}
          >
            Impr.
          </button>
        </div>
      </div>

      {pedido.status === 'aguardando' && pagoOnline(pedido) && (
        <div style={{ margin: '6px 0', fontWeight: 700, color: '#16a34a' }}>✅ PIX pago — aceite ou recuse o pedido</div>
      )}
      {pedido.status === 'aguardando' && !pagoOnline(pedido) && (
        <TimerRegressivo
          createdAt={pedido.created_at}
          aguardandoDesde={pedido.aguardando_desde}
          onExpirado={() => onExpirado(pedido.id)}
        />
      )}

      <div className="pd-cliente">
        <span className="pd-cliente-nome">{pedido.cliente_nome || '—'}</span>
        {pedido.cliente_telefone && (
          <span className="pd-cliente-tel">{pedido.cliente_telefone}</span>
        )}
      </div>

      {enderecoCompleto(pedido) && (
        <div className="pd-endereco">{enderecoCompleto(pedido)}</div>
      )}

      {itens.length > 0 && (
        <ul className="pd-itens">
          {itens.map((item, i) => (
            <li key={i}>
              <span className="pd-item-qtd">{item.quantidade}x</span>
              <span className="pd-item-nome">{item.nome}</span>
              {item.subtotal != null && (
                <span className="pd-item-sub">{fmt(item.subtotal)}</span>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="pd-totais">
        {pedido.subtotal != null && (
          <div className="pd-totais-row">
            <span>Subtotal</span>
            <span>{fmt(pedido.subtotal)}</span>
          </div>
        )}
        {pedido.taxa_entrega != null && (
          <div className="pd-totais-row">
            <span>Taxa de entrega</span>
            <span>{fmt(pedido.taxa_entrega)}</span>
          </div>
        )}
        <div className="pd-totais-row pd-totais-total">
          <span>Total</span>
          <span>{fmt(pedido.total)}</span>
        </div>
      </div>

      <div className="pd-pagamento-row">
        {pagamento === 'pix' && (
          <span className="pd-badge pd-badge-pix">Pix</span>
        )}
        {pagamento === 'pix_entrega' && (
          <span className="pd-badge pd-badge-pix">Pix na entrega</span>
        )}
        {pagamento === 'dinheiro' && (
          <span className="pd-badge pd-badge-dinheiro">Dinheiro</span>
        )}
        {pagamento === 'dinheiro' && pedido.troco_para != null && pedido.troco_para > 0 && (
          <span className="pd-troco">Troco para {fmt(pedido.troco_para)}</span>
        )}
        {pagamento !== 'pix' && pagamento !== 'dinheiro' && pagamento && (
          <span className="pd-badge pd-badge-outro">{pagamento}</span>
        )}
      </div>

      {pedido.observacoes && (
        <div className="pd-obs">
          <span className="pd-obs-label">Obs:</span> {pedido.observacoes}
        </div>
      )}

      <AcoesPedido pedido={pedido} onAtualizarStatus={onAtualizarStatus} onCancelar={onCancelar} />
    </div>
  )
}

function AcoesPedido({ pedido, onAtualizarStatus, onCancelar }) {
  const { status } = pedido

  if (status === 'entregue' || status === 'cancelado') return null

  return (
    <div className="pd-acoes">
      {status === 'aguardando' && (
        <>
          <button
            className="btn pd-btn-confirmar"
            onClick={() => onAtualizarStatus(pedido.id, 'confirmado')}
          >
            Confirmar
          </button>
          <button
            className="btn pd-btn-cancelar"
            onClick={() => onCancelar(pedido)}
          >
            Cancelar
          </button>
        </>
      )}
      {status === 'confirmado' && (
        <button
          className="btn pd-btn-preparo"
          onClick={() => onAtualizarStatus(pedido.id, 'em_preparo')}
        >
          Em preparo
        </button>
      )}
      {status === 'em_preparo' && (
        <button
          className="btn pd-btn-entrega"
          onClick={() => onAtualizarStatus(pedido.id, 'saiu_entrega')}
        >
          Saiu para entrega
        </button>
      )}
      {status === 'saiu_entrega' && (
        <button
          className="btn pd-btn-entregue"
          onClick={() => onAtualizarStatus(pedido.id, 'entregue')}
        >
          Entregue
        </button>
      )}
    </div>
  )
}

function ModalCancelamento({ pedido, onConfirmar, onFechar }) {
  const [motivo, setMotivo] = useState('')
  const [enviando, setEnviando] = useState(false)

  async function handleConfirmar() {
    if (!motivo.trim()) return
    setEnviando(true)
    await onConfirmar(pedido.id, motivo.trim())
    setEnviando(false)
  }

  return (
    <div className="modal-overlay" onClick={onFechar}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <h2>Cancelar pedido #{pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}</h2>
        <div className="form-field">
          <label>Motivo do cancelamento</label>
          <textarea
            rows={4}
            value={motivo}
            onChange={e => setMotivo(e.target.value)}
            placeholder="Ex: Cliente solicitou cancelamento, item fora de estoque..."
            style={{ resize: 'vertical' }}
            autoFocus
          />
        </div>
        <div className="modal-actions">
          <button className="btn btn-secondary" onClick={onFechar}>Voltar</button>
          <button
            className="btn btn-danger"
            disabled={!motivo.trim() || enviando}
            onClick={handleConfirmar}
          >
            {enviando ? 'Cancelando...' : 'Cancelar pedido'}
          </button>
        </div>
      </div>
    </div>
  )
}

function ModalConfiguracoes({ onFechar }) {
  const { empresa } = useAuth()
  const [zeraDiario, setZeraDiario] = useState(false) // config da loja (no banco)
  const [salvando, setSalvando] = useState(false)

  useEffect(() => {
    let vivo = true
    supabase.from('empresas').select('numero_pedido_zera_diario').eq('id', empresa.id).single()
      .then(({ data }) => { if (vivo && data) setZeraDiario(data.numero_pedido_zera_diario === true) })
    return () => { vivo = false }
  }, [empresa.id])

  async function handleSalvar() {
    setSalvando(true)
    // Numeração diária é config da loja (vale em todos os aparelhos) → grava no banco.
    await supabase.from('empresas').update({ numero_pedido_zera_diario: zeraDiario }).eq('id', empresa.id)
    setSalvando(false)
    onFechar()
  }

  return (
    <div className="modal-overlay" onClick={onFechar}>
      <div className="modal pd-modal-cfg" onClick={e => e.stopPropagation()}>
        <h2>Numeração dos pedidos</h2>

        {/* Aceitar automático, som e impressão saíram daqui: já existem no
            gestor (Painel de Pedidos), e cada tela guardava a sua — dava pra
            ligar num lugar e continuar desligado no outro. Sobrou o que só
            existe aqui: a numeração, que é config da loja e vale em todo
            aparelho. */}
        <div className="pd-cfg-secao">
          <div className="pd-cfg-item">
            <div>
              <div className="pd-cfg-item-nome">Zerar a numeracao todo dia</div>
              <div className="pd-cfg-item-desc">O primeiro pedido de cada dia comeca no #1 e reseta sozinho na virada da meia-noite. Desligado, segue continuo (1000-9999).</div>
            </div>
            <button
              type="button"
              className={`pd-toggle ${zeraDiario ? 'ativo' : ''}`}
              onClick={() => setZeraDiario(v => !v)}
              aria-label="Toggle zerar numeracao diaria"
            >
              <span className="pd-toggle-thumb" />
            </button>
          </div>
        </div>

        <div className="modal-actions">
          <button className="btn btn-secondary" onClick={onFechar} disabled={salvando}>Cancelar</button>
          <button className="btn btn-primary" onClick={handleSalvar} disabled={salvando}>{salvando ? 'Salvando...' : 'Salvar'}</button>
        </div>
      </div>
    </div>
  )
}

function EmptyState({ aba, foraDoPeriodo = 0, onVerHistorico }) {
  const mensagens = {
    aguardando: { titulo: 'Nenhum pedido aguardando', sub: 'Novos pedidos aparecerao aqui em tempo real.' },
    ativos:     { titulo: 'Nenhum pedido ativo',      sub: 'Pedidos confirmados e em preparo aparecem aqui.' },
    concluidos: { titulo: 'Nenhum pedido concluido',  sub: 'Entregas realizadas ficarao registradas aqui.' },
    cancelados: { titulo: 'Nenhum pedido cancelado',  sub: 'Pedidos cancelados aparecem aqui para consulta.' },
  }
  const msg = mensagens[aba] || { titulo: 'Nenhum pedido', sub: '' }

  return (
    <div className="empty-state">
      <div className="empty-state-icon">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/>
          <rect x="9" y="3" width="6" height="4" rx="1"/>
          <line x1="9" y1="12" x2="15" y2="12"/>
          <line x1="9" y1="16" x2="13" y2="16"/>
        </svg>
      </div>
      <strong>{msg.titulo}</strong>
      <p>{foraDoPeriodo > 0 ? 'Nada nesta data — mas tem pedidos em outros dias.' : msg.sub}</p>
      {foraDoPeriodo > 0 && (
        <div style={{ marginTop: 12, textAlign: 'center' }}>
          <p style={{ margin: '0 0 8px' }}>
            Há <b>{foraDoPeriodo}</b> pedido{foraDoPeriodo !== 1 ? 's' : ''} nesta aba em <b>outras datas</b>.
          </p>
          <button className="btn btn-primary btn-sm" onClick={onVerHistorico}>
            📜 Ver histórico completo
          </button>
        </div>
      )}
    </div>
  )
}

// NOTA FISCAL (NFC-e) do pedido, dentro do detalhe. Só aparece na loja que ligou a
// emissão e registrou o certificado (Minha Loja → Nota Fiscal). Emitir é sempre
// uma escolha: nada sai sozinho. CPF é opcional (consumidor não identificado vale).
function NotaFiscalDoPedido({ pedido }) {
  const { empresa } = useAuth()
  const [pronta, setPronta] = useState(false)   // loja habilitada pra emitir
  const [nota, setNota] = useState(null)        // nota mais recente deste pedido
  const [cpf, setCpf] = useState('')
  const [emitindo, setEmitindo] = useState(false)
  const [msg, setMsg] = useState(null)

  const carregar = useCallback(async () => {
    if (!empresa?.id || !pedido?.id) return
    const [fis, nf] = await Promise.all([
      supabase.from('empresa_fiscal').select('ativo, focus_registrada, ambiente').eq('empresa_id', empresa.id).maybeSingle(),
      supabase.from('nfce_notas').select('*')
        .eq('pedido_id', pedido.id).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    ])
    setPronta(!!(fis.data?.ativo && fis.data?.focus_registrada))
    setNota(nf.data ?? null)
    // Cliente com CPF/CNPJ no cadastro: o campo já vem preenchido.
    if (pedido.cliente_id) {
      const { data: cli } = await supabase.from('clientes').select('cnpj_cpf').eq('id', pedido.cliente_id).maybeSingle()
      const d = String(cli?.cnpj_cpf ?? '').replace(/\D/g, '')
      if (d.length === 11 || d.length === 14) setCpf(d)
    }
  }, [empresa?.id, pedido?.id, pedido?.cliente_id])
  useEffect(() => { setMsg(null); setCpf(''); carregar() }, [carregar])

  if (!pronta) return null
  if (pedido.status === 'cancelado') return null

  async function emitir() {
    const cpfLimpo = cpf.replace(/\D/g, '')
    if (cpf.trim() && cpfLimpo.length !== 11 && cpfLimpo.length !== 14) { setMsg({ ok: false, txt: 'CPF tem 11 números e CNPJ tem 14 (ou deixe em branco).' }); return }
    setEmitindo(true); setMsg(null)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const base = import.meta.env.VITE_SUPABASE_URL ?? 'https://ycytrsqdvrviihkqfvno.supabase.co'
      const r = await fetch(`${base}/functions/v1/emitir-nfce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ acao: 'emitir', pedido_id: pedido.id, cpf: cpfLimpo || undefined }),
      })
      const resp = await r.json()
      if (resp?.ok || resp?.ja_emitida) {
        setMsg({ ok: true, txt: resp?.ja_emitida ? 'Este pedido já tem nota.' : 'Nota autorizada!' })
        // Cupom fiscal direto na térmica; se o app da impressora não estiver aberto, avisa.
        if (resp?.nota && !resp?.ja_emitida) {
          const { data: cfgF } = await supabase.from('empresa_fiscal').select('nfce_imprimir_ao_emitir').eq('empresa_id', empresa.id).maybeSingle()
          if (cfgF?.nfce_imprimir_ao_emitir !== false) await imprimir(resp.nota, false)
        }
      } else if (resp?.status === 'processando') {
        setMsg({ ok: true, txt: 'Enviada. Aguardando a SEFAZ autorizar — veja de novo em instantes.' })
      } else {
        setMsg({ ok: false, txt: resp?.mensagem || resp?.error || 'Não foi possível emitir.' })
      }
    } catch (e) {
      setMsg({ ok: false, txt: String(e?.message ?? e) })
    } finally {
      setEmitindo(false)
      carregar()
    }
  }

  // Manda o cupom fiscal pra térmica deste computador (app Impressora FWC).
  async function imprimir(n, segundaVia) {
    setMsg(null)
    try {
      const itens = (Array.isArray(pedido.itens) ? pedido.itens : []).map(i => ({
        nome: i.nome ?? i.descricao, quantidade: i.quantidade ?? i.qtd ?? 1, preco: i.preco_unitario ?? i.preco ?? 0,
      }))
      const emp = await empresaParaNota(supabase, empresa.id)
      const r = await fwcFetch('/api/imprimir-nfce', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nota: { ...n, forma_pagamento: pedido.forma_pagamento ?? null, emitida_em: new Date(n.created_at).toLocaleString('pt-BR') },
          empresa: emp, itens, segunda_via: !!segundaVia,
        }),
      })
      const j = await r.json()
      setMsg(j?.ok
        ? { ok: true, txt: 'Cupom enviado para a impressora.' }
        : { ok: false, txt: j?.erro === 'sem impressora' ? 'Nenhuma impressora configurada neste computador.' : (j?.erro || 'O app Impressora FWC deste computador está desatualizado. Feche ele pelo ícone perto do relógio e abra de novo — ele se atualiza sozinho.') })
    } catch {
      setMsg({ ok: false, txt: 'O navegador não chegou no app Impressora FWC deste computador. Confira se ele está aberto e, se estiver, clique no cadeado ao lado do endereço do site → Configurações do site → "Rede local" → Permitir, e tente de novo.' })
    }
  }

  const autorizada = nota?.status === 'autorizada'
  const teste = nota && nota.ambiente !== 'producao'
  return (
    <div>
      <div className="pd-drawer-secao-label">Nota fiscal (NFC-e)</div>
      {autorizada ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
          <span style={{ fontWeight: 700, color: '#16a34a' }}>
            ✅ Nota {nota.numero ? `nº ${nota.numero}` : ''} emitida{teste ? ' (teste)' : ''}
          </span>
          {nota.danfe_url && (
            <a href={nota.danfe_url} target="_blank" rel="noreferrer" className="btn btn-secondary btn-sm">🧾 Abrir cupom</a>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => imprimir(nota, true)}>🖨️ Imprimir</button>
        </div>
      ) : (
        <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {nota?.status === 'rejeitada' && (
            <div style={{ fontSize: 12.5, color: '#dc2626' }}>Última tentativa foi rejeitada: {nota.motivo_rejeicao || 'sem motivo'}</div>
          )}
          {nota?.status === 'processando' && (
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Uma nota está aguardando a SEFAZ. Veja em Notas emitidas.</div>
          )}
          <input
            value={cpf} onChange={e => setCpf(e.target.value)} inputMode="numeric"
            placeholder="CPF ou CNPJ na nota (opcional)"
            style={{ padding: '9px 11px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--input-bg, transparent)', color: 'var(--text)' }}
          />
          <button type="button" className="btn btn-primary" disabled={emitindo} onClick={emitir}>
            {emitindo ? 'Emitindo…' : '🧾 Emitir nota fiscal'}
          </button>
        </div>
      )}
      {msg && (
        <div style={{ marginTop: 6, fontSize: 12.5, fontWeight: 600, color: msg.ok ? '#16a34a' : '#dc2626' }}>{msg.txt}</div>
      )}
    </div>
  )
}

function DrawerDetalhe({ pedido, onFechar, onAtualizarStatus, onCancelar }) {
  const itens = Array.isArray(pedido.itens) ? pedido.itens : []
  const pagamento = ehDividido(pedido) ? textoPagamento(pedido) : (pedido.forma_pagamento || '')
  const dataHora = new Date(pedido.created_at).toLocaleString('pt-BR')
  const endereco = enderecoCompleto(pedido)

  return (
    <div className="pd-drawer" role="dialog" aria-modal="true">
      {/* Cabeçalho */}
      <div className="pd-drawer-header">
        <div className="pd-drawer-titulo">
          <span className="pd-drawer-numero">#{pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}</span>
          {pedido.origem === 'ifood' && pedido.ifood_display_id && (
            <span title="Código do pedido no iFood" style={{
              fontSize: 13, fontWeight: 800, color: '#ea1d2c',
              background: 'rgba(234,29,44,.12)', border: '1px solid #ea1d2c',
              borderRadius: 8, padding: '2px 8px', whiteSpace: 'nowrap',
            }}>
              iFood #{pedido.ifood_display_id}
            </span>
          )}
          <StatusBadge status={pedido.status} />
        </div>
        <button className="pd-drawer-fechar" onClick={onFechar} aria-label="Fechar">✕</button>
      </div>

      <hr className="pd-drawer-divider" />

      {/* Data e horário */}
      <div>
        <div className="pd-drawer-secao-label">Data e horário</div>
        <div className="pd-drawer-data">{dataHora}</div>
      </div>

      {/* Cliente */}
      <div>
        <div className="pd-drawer-secao-label">Cliente</div>
        <div className="pd-drawer-cliente-nome">{pedido.cliente_nome || '—'}</div>
        {pedido.cliente_telefone && (
          <div className="pd-drawer-cliente-tel">{pedido.cliente_telefone}</div>
        )}
      </div>

      {/* Endereço */}
      {endereco && (
        <div>
          <div className="pd-drawer-secao-label">Endereço de entrega</div>
          <div className="pd-drawer-endereco">{endereco}</div>
        </div>
      )}

      <hr className="pd-drawer-divider" />

      {/* Itens */}
      {itens.length > 0 && (
        <div>
          <div className="pd-drawer-secao-label">Itens do pedido</div>
          <ul className="pd-itens" style={{ marginTop: 6 }}>
            {itens.map((item, i) => (
              <li key={i}>
                <span className="pd-item-qtd">{item.quantidade}x</span>
                <span className="pd-item-nome">{item.nome}</span>
                {item.subtotal != null && (
                  <span className="pd-item-sub">{fmt(item.subtotal)}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Totais */}
      <div className="pd-totais">
        {pedido.subtotal != null && (
          <div className="pd-totais-row">
            <span>Subtotal</span>
            <span>{fmt(pedido.subtotal)}</span>
          </div>
        )}
        {pedido.taxa_entrega != null && (
          <div className="pd-totais-row">
            <span>Taxa de entrega</span>
            <span>{fmt(pedido.taxa_entrega)}</span>
          </div>
        )}
        <div className="pd-totais-row pd-totais-total">
          <span>Total</span>
          <span>{fmt(pedido.total)}</span>
        </div>
      </div>

      <hr className="pd-drawer-divider" />

      {/* Pagamento */}
      <div>
        <div className="pd-drawer-secao-label">Forma de pagamento</div>
        <div className="pd-pagamento-row">
          {pagamento === 'pix' && <span className="pd-badge pd-badge-pix">Pix</span>}
          {pagamento === 'pix_entrega' && <span className="pd-badge pd-badge-pix">Pix na entrega</span>}
          {pagamento === 'dinheiro' && <span className="pd-badge pd-badge-dinheiro">Dinheiro</span>}
          {pagamento === 'dinheiro' && pedido.troco_para != null && pedido.troco_para > 0 && (
            <span className="pd-troco">Troco para {fmt(pedido.troco_para)}</span>
          )}
          {pagamento !== 'pix' && pagamento !== 'pix_entrega' && pagamento !== 'dinheiro' && pagamento && (
            <span className="pd-badge pd-badge-outro">{pagamento}</span>
          )}
          {!pagamento && <span className="pd-troco">—</span>}
        </div>
      </div>

      {/* Observações */}
      {pedido.observacoes && (
        <div className="pd-obs">
          <span className="pd-obs-label">Obs:</span> {pedido.observacoes}
        </div>
      )}

      <NotaFiscalDoPedido pedido={pedido} />

      {/* Ações de status */}
      <AcoesPedido pedido={pedido} onAtualizarStatus={onAtualizarStatus} onCancelar={onCancelar} />
    </div>
  )
}

// ─── Ícone grade (cards) ───
function IconeGrade() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/>
      <rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>
    </svg>
  )
}

// ─── Ícone lista (tabela) ───
function IconeLista() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/>
      <line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>
    </svg>
  )
}

// ─── Tabela de pedidos ───
function TabelaPedidos({ pedidos, taxaPlataforma, ifoodSaldos = {}, onRowClick, agruparPorDia = false, totaisPorDia = {}, entregadores = {} }) {
  const totalBruto = pedidos.reduce((acc, p) => acc + Number(p.total || 0), 0)
  const totalLiquido = pedidos.reduce((acc, p) => acc + calcLiquidoPorPedido(p, taxaPlataforma, ifoodSaldos), 0)
  const naEntrega = pedidos.map(p => partesIfoodEntrega(p, ifoodSaldos)).filter(Boolean)

  if (pedidos.length === 0) return null

  return (
    <div>
      <div className="data-table">
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th>Nº Pedido</th>
              <th>Origem</th>
              <th>Data</th>
              <th>Horário</th>
              <th>Cliente</th>
              {/* Quem levou. O dono pergunta isso o tempo todo ("quem entregou o
                  #38?") e so dava pra saber abrindo pedido por pedido. */}
              <th>Entregador</th>
              <th>Status</th>
              <th style={{ textAlign: 'right' }}>Total</th>
              <th style={{ textAlign: 'right' }}>Líquido</th>
            </tr>
          </thead>
          <tbody>
            {(() => {
              const linhas = []
              let ultimoDia = null
              for (const pedido of pedidos) {
              const dt = new Date(pedido.created_at)
              const data = dt.toLocaleDateString('pt-BR')
              const hora = dt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
              const liquido = calcLiquidoPorPedido(pedido, taxaPlataforma, ifoodSaldos)
              // Cabeçalho do dia (só na aba Concluídos): total daquele dia + separação
              if (agruparPorDia && data !== ultimoDia) {
                ultimoDia = data
                const t = totaisPorDia[data]
                linhas.push(
                  <tr key={`dia-${data}`} className="pd-dia-row">
                    <td colSpan={9}>
                      <div className="pd-dia-header">
                        <span className="pd-dia-data">📅 {data}</span>
                        {t && (
                          <span className="pd-dia-tot">
                            {t.count} pedido{t.count !== 1 ? 's' : ''} · Bruto <b>{fmt(t.bruto)}</b> · Líquido <b style={{ color: 'var(--success)' }}>{fmt(t.liquido)}</b>
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              }
              linhas.push(
                <tr key={pedido.id} style={{ cursor: 'pointer' }} onClick={() => onRowClick?.(pedido)}>
                  <td>
                    <span className="pd-tabela-num">
                      #{pedido.numero_pedido ?? pedido.id.slice(-4).toUpperCase()}
                    </span>
                  </td>
                  <td><OrigemBadge origem={pedido.origem} /></td>
                  <td style={{ color: 'var(--text-muted)', fontSize: 13 }}>{data}</td>
                  <td style={{ color: 'var(--text-muted)', fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>{hora}</td>
                  <td style={{ fontWeight: 500 }}>{pedido.cliente_nome || 'Anônimo'}</td>
                  <td style={{ fontSize: 13 }}>
                    {pedido.tipo_entrega === 'retirada'
                      ? <span style={{ color: 'var(--text-muted)' }}>Retirada</span>
                      : entregadores[pedido.entregador_id]
                        ? <span style={{ fontWeight: 500 }}>{entregadores[pedido.entregador_id]}</span>
                        : <span style={{ color: 'var(--text-muted)' }}>&mdash;</span>}
                  </td>
                  <td>
                    <StatusBadge status={pedido.status} />
                  </td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 500 }}>
                    {fmt(pedido.total)}
                  </td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 600, color: 'var(--success)' }}>
                    {fmt(liquido)}
                    {(() => {
                      const e = partesIfoodEntrega(pedido, ifoodSaldos)
                      return e && (
                        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', lineHeight: 1.45, whiteSpace: 'nowrap' }}>
                          <div>💵 Na entrega {fmt(e.naMao)}</div>
                          <div style={{ color: e.repasse < 0 ? 'var(--danger)' : '#ea1d2c' }}>
                            {e.repasse < 0 ? 'iFood desconta' : 'iFood repassa'} {fmt(Math.abs(e.repasse))}{e.previsto ? ' (previsto)' : ''}
                          </div>
                        </div>
                      )
                    })()}
                  </td>
                </tr>
              )
              }
              return linhas
            })()}
          </tbody>
        </table>
      </div>
      <div className="pd-tabela-rodape">
        <span className="pd-tabela-rodape-count">{pedidos.length} pedido{pedidos.length !== 1 ? 's' : ''}</span>
        <span className="pd-tabela-rodape-sep" />
        <span>Total bruto: <strong>{fmt(totalBruto)}</strong></span>
        <span className="pd-tabela-rodape-sep" />
        <span>Total líquido: <strong style={{ color: 'var(--success)' }}>{fmt(totalLiquido)}</strong></span>
        {naEntrega.length > 0 && (
          <>
            <span className="pd-tabela-rodape-sep" />
            <span>iFood na entrega: recebido <strong>{fmt(naEntrega.reduce((a, e) => a + e.naMao, 0))}</strong> · repasse <strong>{fmt(naEntrega.reduce((a, e) => a + e.repasse, 0))}</strong></span>
          </>
        )}
      </div>
    </div>
  )
}

// Lê um parâmetro da URL só se tiver o formato esperado (lixo na URL vira vazio).
function paramDaUrl(nome, formato) {
  try {
    const v = new URLSearchParams(window.location.search).get(nome) || ''
    return formato.test(v) ? v : ''
  } catch { return '' }
}

export default function PedidosDelivery() {
  const { empresa } = useAuth()
  const [pedidos, setPedidos] = useState([])
  const [carregando, setCarregando] = useState(true)
  const [abaAtiva, setAbaAtiva] = useState(() => localStorage.getItem(ABA_KEY) || 'aguardando')
  const [pedidoCancelando, setPedidoCancelando] = useState(null)
  const [modalCfg, setModalCfg] = useState(false)
  const [config] = useState(lerConfig) // so leitura: quem edita e o gestor
  const [viewMode, setViewMode] = useState(lerViewMode)
  // Nasce SEM filtro de data (mostra tudo). A pessoa escolhe o período se quiser.
  // Exceção: a tela Avaliações abre o pedido por aqui (?busca=N&dia=aaaa-mm-dd).
  // O dia entra porque sem período a lista só carrega os últimos 100 pedidos —
  // pedido de duas semanas atrás não seria achado pela busca.
  const [dataInicio, setDataInicio] = useState(() => paramDaUrl('dia', /^\d{4}-\d{2}-\d{2}$/))
  const [dataFim, setDataFim] = useState(() => paramDaUrl('dia', /^\d{4}-\d{2}-\d{2}$/))
  // Paginação: 10 por página (a pessoa pode estender pra 30) + navegação.
  const [porPagina, setPorPagina] = useState(10)
  const [pagina, setPagina] = useState(1)
  const [taxaPlataforma, setTaxaPlataforma] = useState(0)
  const [pedidoDetalhe, setPedidoDetalhe] = useState(null)
  // { id do entregador: nome } - so pra escrever o nome na lista. Os pedidos ja
  // trazem `entregador_id`; o que faltava era o nome.
  const [entregadores, setEntregadores] = useState({})
  const [ifoodSaldos, setIfoodSaldos] = useState({})
  const [filtroOrigem, setFiltroOrigem] = useState('todos')
  const [busca, setBusca] = useState(() => paramDaUrl('busca', /^[\w.-]{1,20}$/))

  // Mantém o drawer sincronizado quando o pedido é atualizado via Realtime
  useEffect(() => {
    if (!pedidoDetalhe) return
    const atualizado = pedidos.find(p => p.id === pedidoDetalhe.id)
    if (atualizado && atualizado !== pedidoDetalhe) setPedidoDetalhe(atualizado)
  }, [pedidos, pedidoDetalhe])

  // Ref para acessar config atualizada dentro do closure do Realtime sem re-subscribing
  const configRef = useRef(config)
  useEffect(() => { configRef.current = config }, [config])

  // Ref com a lista atual — usado no Realtime pra saber se um pedido já estava no
  // painel (ex.: distinguir "PIX acabou de ser pago e entrou agora" de um update comum).
  const pedidosRef = useRef(pedidos)
  useEffect(() => { pedidosRef.current = pedidos }, [pedidos])

  // O auto-aceitar roda dentro da inscricao do Realtime, que e montada uma vez
  // so — pegar a funcao por ref evita remontar o canal a cada render.
  const notificarClienteRef = useRef(null)

  // App Impressora FWC rodando + logado + com impressora? Se sim, ELE imprime os
  // pedidos sozinho (pela conexão realtime dele). O navegador NÃO deve mandar
  // imprimir também, senão sai 2 vias (o cupom vai pro app pelos dois caminhos).
  const fwcImprimeRef = useRef(false)
  useEffect(() => {
    let vivo = true
    const ping = async () => {
      let on = false
      try {
        const r = await fwcFetch('/api/status', { timeout: 3000, cache: 'no-store' })
        const j = await r.json().catch(() => null)
        on = !!(j && j.logado && j.impressora)
      } catch (e) { on = false }
      if (vivo) fwcImprimeRef.current = on
    }
    ping(); const id = setInterval(ping, 15000)
    return () => { vivo = false; clearInterval(id) }
  }, [])

  // Evita imprimir o mesmo pedido duas vezes (ex.: imprimiu ao chegar e depois ao aceitar)
  const impressosRef = useRef(new Set())
  function imprimirAutoUmaVez(pedido) {
    if (!pedido || impressosRef.current.has(pedido.id)) return
    impressosRef.current.add(pedido.id)
    // App FWC ativo → ele imprime pela conexão dele; o navegador não imprime junto.
    if (fwcImprimeRef.current) return
    imprimirPedido(pedido)
  }

  // Persiste modo de visualização
  useEffect(() => {
    localStorage.setItem(VIEW_MODE_KEY, viewMode)
  }, [viewMode])

  // Lembra a aba escolhida (Aguardando/Ativos/Concluídos/Cancelados) ao sair e voltar
  useEffect(() => {
    localStorage.setItem(ABA_KEY, abaAtiva)
  }, [abaAtiva])

  // ── Heartbeat: sinaliza que o painel está online ───────────
  useEffect(() => {
    if (!empresa) return
    async function heartbeat() {
      await supabase
        .from('empresas')
        .update({ last_heartbeat_at: new Date().toISOString() })
        .eq('id', empresa.id)
    }
    heartbeat()
    const timer = setInterval(heartbeat, 60_000)
    return () => clearInterval(timer)
  }, [empresa])

  // ── Busca taxa da plataforma ──────────────────────────────
  useEffect(() => {
    if (!empresa) return
    async function buscarTaxa() {
      const { data: emp } = await supabase
        .from('empresas')
        .select('taxa_plataforma')
        .eq('id', empresa.id)
        .single()
      setTaxaPlataforma(emp?.taxa_plataforma ?? 0)
    }
    buscarTaxa()
  }, [empresa])

  // Nomes dos entregadores, uma vez so. Os pedidos ja trazem `entregador_id`;
  // sem isto a lista mostraria um id, que nao diz nada pra ninguem.
  useEffect(() => {
    if (!empresa) return
    let vivo = true
    supabase.from('profiles').select('id, nome').eq('empresa_id', empresa.id).eq('perfil', 'entregador')
      .then(({ data }) => {
        if (vivo) setEntregadores(Object.fromEntries((data ?? []).map(p => [p.id, p.nome])))
      })
    return () => { vivo = false }
  }, [empresa])

  const carregarPedidos = useCallback(async () => {
    if (!empresa) return
    setCarregando(true)

    // Sem período escolhido: só os últimos 100, que é o dia a dia da loja e
    // carrega rápido. COM período: busca no banco, senão o filtro de data
    // peneiraria apenas esses 100 — numa loja de 60 pedidos/dia isso é ~2 dias,
    // e escolher a semana passada mostrava "nada nesta data" com os pedidos lá.
    const base = () => {
      let q = supabase
        .from('pedidos_delivery')
        .select('*')
        .eq('empresa_id', empresa.id)
        // PIX ainda não pago (aguardando_pagamento) NÃO aparece na loja — só entra
        // quando o Mercado Pago confirmar (vira 'aguardando') ou some se expirar.
        .neq('status', 'aguardando_pagamento')
        .order('created_at', { ascending: false })
      // O input devolve 'aaaa-mm-dd' no fuso de quem está olhando; o banco guarda
      // com fuso. Monta o dia inteiro local pra não perder o começo nem o fim.
      if (dataInicio) q = q.gte('created_at', new Date(`${dataInicio}T00:00:00`).toISOString())
      if (dataFim) q = q.lte('created_at', new Date(`${dataFim}T23:59:59.999`).toISOString())
      return q
    }

    let pedidosCarregados = []
    if (dataInicio || dataFim) {
      // fetchAll pagina de 1000 em 1000 — sem ele o mês fecharia em 1000 e os
      // totais sairiam menores que o real.
      const { data } = await fetchAll(base)
      pedidosCarregados = data || []
    } else {
      const { data } = await base().limit(100)
      pedidosCarregados = data || []
    }
    setPedidos(pedidosCarregados)

    // Busca saldos reais da API financeira do iFood para os pedidos carregados
    const oids = pedidosCarregados
      .filter(p => p.origem === 'ifood' && p.ifood_order_id)
      .map(p => p.ifood_order_id)
    if (oids.length > 0) {
      const { data: sv } = await supabase.from('ifood_vendas')
        .select('venda_id, saldo')
        .eq('empresa_id', empresa.id)
        .in('venda_id', oids)
      if (sv) setIfoodSaldos(Object.fromEntries(sv.map(r => [r.venda_id, r.saldo])))
    }

    setCarregando(false)
  }, [empresa, dataInicio, dataFim])

  useEffect(() => {
    if (!empresa) return
    carregarPedidos()

    const channel = supabase
      .channel('pedidos_delivery_' + empresa.id)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'pedidos_delivery',
        filter: `empresa_id=eq.${empresa.id}`,
      }, async (payload) => {
        if (payload.eventType === 'INSERT') {
          const novoPedido = payload.new
          // PIX aguardando pagamento não aparece até o Mercado Pago confirmar.
          if (novoPedido.status === 'aguardando_pagamento') return
          setPedidos(prev => [novoPedido, ...prev])

          if (novoPedido.status === 'aguardando') {
            const cfg = configRef.current
            if (cfg.somAtivo) tocarSom()

            // Imprime AO CHEGAR (não depende do auto-aceitar)
            if (cfg.imprimirAuto) imprimirAutoUmaVez(novoPedido)

            if (cfg.autoAceitar) {
              await supabase
                .from('pedidos_delivery')
                .update({ status: 'confirmado' })
                .eq('id', novoPedido.id)
              notificarClienteRef.current?.(novoPedido.id, 'confirmado')
            }
          }
        } else if (payload.eventType === 'UPDATE') {
          const novo = payload.new
          // Continua como PIX não pago: garante que não fique na lista.
          if (novo.status === 'aguardando_pagamento') {
            setPedidos(prev => prev.filter(p => p.id !== novo.id))
            return
          }
          const jaEstava = pedidosRef.current.some(p => p.id === novo.id)
          setPedidos(prev => {
            const existe = prev.some(p => p.id === novo.id)
            return existe ? prev.map(p => p.id === novo.id ? novo : p) : [novo, ...prev]
          })
          // Acabou de entrar na loja agora (ex.: PIX confirmado → 'aguardando'):
          // trata como pedido novo (som, impressão, auto-aceitar).
          if (!jaEstava && novo.status === 'aguardando') {
            const cfg = configRef.current
            if (cfg.somAtivo) tocarSom()
            if (cfg.imprimirAuto) imprimirAutoUmaVez(novo)
            if (cfg.autoAceitar) {
              await supabase
                .from('pedidos_delivery')
                .update({ status: 'confirmado' })
                .eq('id', novo.id)
              notificarClienteRef.current?.(novo.id, 'confirmado')
            }
          }
        } else if (payload.eventType === 'DELETE') {
          setPedidos(prev => prev.filter(p => p.id !== payload.old.id))
        }
      })
      .subscribe()

    return () => { channel.unsubscribe() }
  }, [empresa, carregarPedidos])

  // Aviso no zap a cada passo do pedido. Esta tela mudava status direto no
  // banco e nao chamava ninguem — quem pediu pelo site nao recebia nem o
  // "pedido confirmado" nem o "saiu para entrega", e ninguem via que faltou.
  // A funcao tem trava de duplicata (whatsapp_notify_dedup), entao chamar aqui
  // e no Painel nao manda a mensagem duas vezes.
  async function notificarCliente(pedidoId, novoStatus) {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      await fetch(`${SUPABASE_URL}/functions/v1/whatsapp-pedido-notify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token ?? SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({ pedido_id: pedidoId, novo_status: novoStatus }),
      })
    } catch {
      // silencioso — o aviso e best-effort, nao pode travar a tela do lojista
    }
  }
  useEffect(() => { notificarClienteRef.current = notificarCliente })

  async function handleAtualizarStatus(id, novoStatus) {
    const update = { status: novoStatus }

    // Código de confirmação de 4 dígitos ao despachar — só quando a loja usa.
    // Esta tela gerava sempre, ignorando o ajuste: a loja desligava o código e
    // continuava sendo obrigada a digitar um, porque a confirmação só olha se o
    // pedido TEM código guardado.
    if (novoStatus === 'saiu_entrega') {
      const cod = novoCodigoEntrega(await exigeCodigoEntrega())
      if (cod) update.codigo_entrega = cod
    }

    await supabase
      .from('pedidos_delivery')
      .update(update)
      .eq('id', id)

    // Imprime ao aceitar também (cobre pedidos que chegaram com o painel fechado).
    // O controle de "uma vez só" evita cupom duplicado se já imprimiu ao chegar.
    if (novoStatus === 'confirmado' && config.imprimirAuto) {
      const pedido = pedidos.find(p => p.id === id)
      if (pedido) imprimirAutoUmaVez(pedido)
    }

    notificarCliente(id, novoStatus)
  }

  async function handleConfirmarCancelamento(id, motivo) {
    await supabase
      .from('pedidos_delivery')
      .update({ status: 'cancelado', motivo_cancelamento: motivo })
      .eq('id', id)
    notificarCliente(id, 'cancelado')
    setPedidoCancelando(null)
  }

  async function handleExpirado(id) {
    const pedido = pedidos.find(p => p.id === id)
    if (pagoOnline(pedido)) return

    if (pedido?.mp_payment_id) {
      const { data: { session } } = await supabase.auth.getSession()
      await fetch(`${SUPABASE_URL}/functions/v1/refund-pix`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token ?? SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({ order_id: id, motivo: 'Tempo de aceite esgotado' }),
      })
    } else {
      const { data: cancelado } = await supabase
        .from('pedidos_delivery')
        .update({ status: 'cancelado', motivo_cancelamento: 'Tempo de aceite esgotado' })
        .eq('id', id)
        .eq('status', 'aguardando')
        .select('id')
      // So avisa se o cancelamento pegou — o filtro de status pode nao casar
      // (alguem aceitou o pedido no mesmo segundo) e o cliente levaria um
      // "pedido cancelado" de um pedido que a loja aceitou.
      if (cancelado?.length) notificarCliente(id, 'cancelado')
    }
  }

  if (!empresa) return null

  const abaConfig = ABAS.find(a => a.id === abaAtiva)

  // ── Busca por código/cliente: quando ativa, varre TODAS as abas, origens e datas ──
  const buscaLimpa = busca.trim().toLowerCase()
  const casaBusca = p => {
    if (!buscaLimpa) return true
    const campos = [p.numero_pedido, p.ifood_display_id, p.codigo_entrega, p.cliente_nome, p.cliente_telefone, String(p.id || '').slice(-4)]
    return campos.filter(Boolean).join(' ').toLowerCase().includes(buscaLimpa)
  }
  // ── Filtro por aba/origem/data (a busca, quando ativa, ignora todos eles) ──
  // Dentro do período de datas escolhido (a busca ignora as datas).
  const dentroPeriodo = (p) => {
    if (!dataInicio && !dataFim) return true
    const dt = new Date(p.created_at)
    const dtStr = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
    if (dataInicio && dtStr < dataInicio) return false
    if (dataFim && dtStr > dataFim) return false
    return true
  }
  const pedidosPeriodo = buscaLimpa ? pedidos : pedidos.filter(dentroPeriodo)
  const pedidosPorAba = buscaLimpa ? pedidos : pedidosPeriodo.filter(p => abaConfig?.statuses.includes(p.status))
  const pedidosFiltrados = pedidosPorAba.filter(p => {
    if (buscaLimpa) return casaBusca(p)
    if (filtroOrigem !== 'todos') {
      const origem = p.origem ?? 'cardapio'
      if (origem !== filtroOrigem) return false
    }
    return true
  })
  // Pedidos desta aba/origem que existem FORA do período (pra sugerir o histórico).
  const foraDoPeriodo = (!buscaLimpa && pedidosFiltrados.length === 0)
    ? pedidos.filter(p => abaConfig?.statuses.includes(p.status)
        && (filtroOrigem === 'todos' || (p.origem ?? 'cardapio') === filtroOrigem)
        && !dentroPeriodo(p)).length
    : 0

  const totalAguardando = pedidos.filter(p => p.status === 'aguardando' && (filtroOrigem === 'todos' || (p.origem ?? 'cardapio') === filtroOrigem)).length
  const temFiltroData = dataInicio || dataFim

  // Paginação da lista visível
  const totalPaginas = Math.max(1, Math.ceil(pedidosFiltrados.length / porPagina))
  const paginaAtual = Math.min(pagina, totalPaginas)
  const pedidosPagina = pedidosFiltrados.slice((paginaAtual - 1) * porPagina, paginaAtual * porPagina)
  // Volta pra 1ª página sempre que muda o filtro/aba/quantidade por página
  useEffect(() => { setPagina(1) }, [abaAtiva, filtroOrigem, buscaLimpa, dataInicio, dataFim, porPagina])

  // Totais por dia (só na aba Concluídos) — pra mostrar o total de cada dia no histórico.
  const totaisPorDia = {}
  if (abaAtiva === 'concluidos') {
    for (const p of pedidosFiltrados) {
      const d = new Date(p.created_at).toLocaleDateString('pt-BR')
      const t = (totaisPorDia[d] ??= { count: 0, bruto: 0, liquido: 0 })
      t.count++
      t.bruto += Number(p.total || 0)
      t.liquido += calcLiquidoPorPedido(p, taxaPlataforma, ifoodSaldos)
    }
  }

  return (
    <div>
      <div className="page-header">
        <div className="pd-titulo-wrap">
          <h1>Pedidos Delivery</h1>
          {totalAguardando > 0 && (
            <span className="pd-badge-pulsante">{totalAguardando}</span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div className="pd-view-toggle">
            <button
              className={`pd-view-btn ${viewMode === 'cards' ? 'ativo' : ''}`}
              title="Visualização em cards"
              aria-label="Modo cards"
              onClick={() => setViewMode('cards')}
            >
              <IconeGrade />
            </button>
            <button
              className={`pd-view-btn ${viewMode === 'tabela' ? 'ativo' : ''}`}
              title="Visualização em tabela"
              aria-label="Modo tabela"
              onClick={() => setViewMode('tabela')}
            >
              <IconeLista />
            </button>
          </div>
          <button
            className="btn btn-secondary pd-btn-cfg"
            onClick={() => setModalCfg(true)}
            title="Numeração dos pedidos"
          >
            Nº pedidos
          </button>
          {/* "Loja aberta/fechada" saiu: o mesmo botão está no gestor (Painel
              de Pedidos), que é a tela de operação. Dois interruptores pro
              mesmo `delivery_ativo` é convite pra alguém achar que abriu a loja
              numa tela enquanto a outra mostra outra coisa. */}
        </div>
      </div>

      {/* ── Filtro de data ── */}
      <div className="pd-filtros">
        <span className="pd-filtros-label">Período:</span>
        <input
          type="date"
          value={dataInicio}
          onChange={e => setDataInicio(e.target.value)}
          title="Data início"
        />
        <span className="pd-filtros-sep">até</span>
        <input
          type="date"
          value={dataFim}
          onChange={e => setDataFim(e.target.value)}
          title="Data fim"
        />
        {temFiltroData && (
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => { setDataInicio(''); setDataFim('') }}
          >
            Limpar
          </button>
        )}
      </div>

      {/* ── Busca por código/cliente (varre todas as abas, origens e datas) ── */}
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center', maxWidth: 480, marginBottom: 12 }}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
          style={{ position: 'absolute', left: 12, pointerEvents: 'none' }} aria-hidden="true">
          <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
        <input
          type="search"
          value={busca}
          onChange={e => setBusca(e.target.value)}
          placeholder="Buscar por cód. iFood, nº do pedido ou cliente — em todas as abas"
          style={{
            width: '100%', padding: '10px 12px 10px 38px', borderRadius: 10, fontSize: 14,
            border: '1.5px solid var(--border)', background: 'var(--surface, var(--bg))', color: 'var(--text)', boxSizing: 'border-box',
          }}
        />
        {busca && (
          <button type="button" onClick={() => setBusca('')} aria-label="Limpar busca"
            style={{ position: 'absolute', right: 8, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: 18, lineHeight: 1, padding: 6 }}>
            ×
          </button>
        )}
      </div>
      {buscaLimpa && (
        <div style={{ fontSize: 12.5, color: 'var(--primary)', fontWeight: 700, marginBottom: 10 }}>
          🔎 Buscando em todas as abas e origens — {pedidosFiltrados.length} resultado{pedidosFiltrados.length === 1 ? '' : 's'}
        </div>
      )}

      {/* ── Filtro de origem ── */}
      <div style={{ display: 'flex', gap: 6, marginBottom: 10, flexWrap: 'wrap' }}>
        {[
          { id: 'todos', label: 'Todos' },
          { id: 'ifood',     label: 'iFood',     ...ORIGEM_CONFIG.ifood },
          { id: 'whatsapp', label: 'WhatsApp', ...ORIGEM_CONFIG.whatsapp },
          { id: 'cardapio',  label: 'Cardápio',  ...ORIGEM_CONFIG.cardapio },
          { id: 'app',       label: 'App',        ...ORIGEM_CONFIG.app },
          { id: 'balcao',    label: 'Balcão',    ...ORIGEM_CONFIG.balcao },
        ].map(opt => {
          const ativo = filtroOrigem === opt.id
          // Conta só dentro da aba de status selecionada (Aguardando, Concluídos…),
          // pra o número bater com o que a lista mostra.
          const countOrigem = pedidosPorAba.filter(p => {
            const o = p.origem ?? 'cardapio'
            return opt.id === 'todos' ? true : o === opt.id
          }).length
          return (
            <button
              key={opt.id}
              onClick={() => setFiltroOrigem(opt.id)}
              style={{
                display: 'flex', alignItems: 'center', gap: 6,
                padding: '5px 12px', borderRadius: 20, fontSize: 13, fontWeight: 600,
                cursor: 'pointer',
                border: ativo
                  ? `2px solid ${opt.bg ?? 'var(--primary)'}`
                  : '2px solid var(--border)',
                background: ativo ? (opt.bg ?? 'var(--primary)') : 'transparent',
                color: ativo ? (opt.color ?? '#fff') : 'var(--text)',
                transition: 'all 120ms',
              }}
            >
              {opt.label}
              {countOrigem > 0 && (
                <span style={{
                  background: ativo ? 'rgba(255,255,255,0.25)' : 'var(--border)',
                  color: ativo ? '#fff' : 'var(--text-muted)',
                  borderRadius: 10, padding: '0 6px', fontSize: 11, fontWeight: 700,
                }}>
                  {countOrigem}
                </span>
              )}
            </button>
          )
        })}
      </div>

      <div className="pd-abas">
        {ABAS.map(aba => {
          const count = pedidosPeriodo.filter(p => {
            if (!aba.statuses.includes(p.status)) return false
            if (filtroOrigem !== 'todos') {
              const o = p.origem ?? 'cardapio'
              if (o !== filtroOrigem) return false
            }
            return true
          }).length
          return (
            <button
              key={aba.id}
              className={`pd-aba ${abaAtiva === aba.id ? 'ativa' : ''}`}
              onClick={() => setAbaAtiva(aba.id)}
            >
              {aba.label}
              {count > 0 && <span className="pd-aba-count">{count}</span>}
            </button>
          )
        })}
      </div>

      {carregando ? (
        <div className="pd-grid">
          {[1, 2, 3].map(i => (
            <div key={i} className="pd-card pd-card-skeleton">
              <div className="skeleton-row" style={{ width: '40%', marginBottom: 12 }} />
              <div className="skeleton-row" style={{ width: '70%', marginBottom: 8 }} />
              <div className="skeleton-row" style={{ width: '55%', marginBottom: 8 }} />
              <div className="skeleton-row" style={{ width: '30%' }} />
            </div>
          ))}
        </div>
      ) : pedidosFiltrados.length === 0 ? (
        <EmptyState aba={abaAtiva} foraDoPeriodo={foraDoPeriodo} onVerHistorico={() => { setDataInicio(''); setDataFim('') }} />
      ) : viewMode === 'tabela' ? (
        <TabelaPedidos pedidos={pedidosPagina} taxaPlataforma={taxaPlataforma} ifoodSaldos={ifoodSaldos} onRowClick={setPedidoDetalhe} agruparPorDia={abaAtiva === 'concluidos'} totaisPorDia={totaisPorDia} entregadores={entregadores} />
      ) : (
        <div className="pd-grid">
          {pedidosPagina.map(pedido => (
            <CardPedido
              key={pedido.id}
              pedido={pedido}
              onAtualizarStatus={handleAtualizarStatus}
              onCancelar={p => setPedidoCancelando(p)}
              onImprimirPedido={imprimirPedido}
              onExpirado={handleExpirado}
            />
          ))}
        </div>
      )}

      {/* Paginação: 10 por página, dá pra estender pra 30, e navega entre páginas */}
      {!carregando && pedidosFiltrados.length > 0 && (
        <div className="pagination" style={{ flexWrap: 'wrap' }}>
          <button
            className="btn btn-secondary btn-sm"
            disabled={paginaAtual <= 1}
            onClick={() => setPagina(p => Math.max(1, p - 1))}
          >
            ← Anterior
          </button>
          <span className="pagination-info">
            Página {paginaAtual} de {totalPaginas} · {pedidosFiltrados.length} pedido{pedidosFiltrados.length === 1 ? '' : 's'}
          </span>
          <button
            className="btn btn-secondary btn-sm"
            disabled={paginaAtual >= totalPaginas}
            onClick={() => setPagina(p => Math.min(totalPaginas, p + 1))}
          >
            Próxima →
          </button>
          <span className="pagination-info" style={{ marginLeft: 12 }}>Por página:</span>
          {[10, 30].map(n => (
            <button
              key={n}
              className={`btn btn-sm ${porPagina === n ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setPorPagina(n)}
            >
              {n}
            </button>
          ))}
        </div>
      )}

      {pedidoCancelando && (
        <ModalCancelamento
          pedido={pedidoCancelando}
          onConfirmar={handleConfirmarCancelamento}
          onFechar={() => setPedidoCancelando(null)}
        />
      )}

      {modalCfg && (
        <ModalConfiguracoes onFechar={() => setModalCfg(false)} />
      )}

      {/* Drawer de detalhe — visível apenas no modo tabela */}
      {pedidoDetalhe && (
        <>
          <div className="pd-drawer-overlay" onClick={() => setPedidoDetalhe(null)} />
          <DrawerDetalhe
            pedido={pedidoDetalhe}
            onFechar={() => setPedidoDetalhe(null)}
            onAtualizarStatus={handleAtualizarStatus}
            onCancelar={p => { setPedidoDetalhe(null); setPedidoCancelando(p) }}
          />
        </>
      )}
    </div>
  )
}
